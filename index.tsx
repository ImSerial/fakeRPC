/*
 * FakeRPC : Vencord userplugin
 * Fake Rich Presence multi-profils : Twitch (En direct), Regarde (Watching),
 * Spotify (Écoute, vrai lien de morceau obligatoire, sans boutons),
 * PlayStation et Xbox (En direct ou Joue, icône console) et Personnalisé.
 * Tous activables en même temps, persistants, réappliqués après reconnexion.
 *
 * Ce que fait Discord (vérifié dans son code client, 2026-11) et pourquoi
 * le plugin est construit comme ça :
 * 1. L'affichage du profil fusionne les activités qui ont le même
 *    application_id OU le même nom. Avec "0" partout, une seule carte.
 *    → pas d'application_id (sauf App ID fourni) et noms rendus uniques.
 * 2. LocalActivityStore jette les activités sans application_id, et
 *    SelfPresenceStore jette les « Écoute » sans app ou les Spotify sans
 *    vraie lecture Spotify. → deux patchs qui laissent passer NOS activités.
 * 3. START_SESSION vide toutes les activités locales. → on renvoie tout.
 * 4. USER_SETTINGS_PROTO_UPDATE recalcule les flags (casse SYNC|PLAY du
 *    mode Spotify natif). → on renvoie l'activité si ses flags ont changé.
 * 5. Une seule activité « Joue » (PLAYING) est envoyée au serveur.
 */

import { definePluginSettings } from "@api/Settings";
import { getUserSettingLazy } from "@api/UserSettings";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { ActivityType } from "@vencord/discord-types/enums";
import { findByPropsLazy, findStoreLazy } from "@webpack";
import { ApplicationAssetUtils, FluxDispatcher, React, showToast, UserStore, useState } from "@webpack/common";
import type { ReactNode } from "react";

import type { SpotifyTrackMeta } from "./native";
import managedStyle from "./styles.css?managed";

// Partie native (fetch sans CORS). Absente sur la version web de Vencord.
const Native = (VencordNative?.pluginHelpers?.FakeRPC ?? null) as PluginNative<typeof import("./native")> | null;

// La partie native ne se recharge qu'au lancement COMPLET de Discord (pas
// avec Ctrl+R) : après une mise à jour, une fonction peut manquer. On ne
// plante jamais pour ça, on prévient une seule fois.
let warnedStaleNative = false;
function nativeFn<K extends keyof NonNullable<typeof Native>>(name: K): NonNullable<typeof Native>[K] | null {
    const fn = (Native as any)?.[name];
    if (typeof fn === "function") return fn;
    if (Native && !warnedStaleNative) {
        warnedStaleNative = true;
        console.warn(`[FakeRPC] partie native trop ancienne (${String(name)} absente) : redémarre complètement Discord`);
        showToast({ text: "FakeRPC a été mis à jour : quitte complètement Discord (icône près de l'horloge > Quitter) puis relance-le.", variant: "critical" });
    }
    return null;
}

const ShowCurrentGame = getUserSettingLazy<boolean>("status", "showCurrentGame")!;

const LocalActivityStore = findStoreLazy("LocalActivityStore");
const SelfPresenceStore = findStoreLazy("SelfPresenceStore");
const SessionsStore = findStoreLazy("SessionsStore");
const ConnectedAccountsStore = findStoreLazy("ConnectedAccountsStore");

const hasSpotifyLinked = () => {
    try {
        return (ConnectedAccountsStore.getAccounts?.() ?? []).some((a: any) => a?.type === "spotify");
    } catch {
        return false;
    }
};

// Marque nos activités. Un Symbol n'est jamais envoyé au serveur (ignoré
// par JSON) mais survit aux copies {...act} que Discord fait en interne.
const FAKE = Symbol.for("vc-fakerpc");
const isFake = (a: any) => a?.[FAKE] === true;

function ensureActivitySharing() {
    try {
        if (ShowCurrentGame.getSetting() === false) ShowCurrentGame.updateSetting(true);
    } catch (e) {
        console.error("[FakeRPC] showCurrentGame", e);
    }
}

// App ID qui EXISTE (sinon /external-assets échoue), seulement pour
// transformer une URL d'image en asset externe (mp:external/...). L'asset
// n'est pas lié à l'app. Celui du plugin musicRichPresence de Vencord.
// (L'ancien 1239490006054207550 renvoie « Unknown Application ».)
const ASSET_APP_ID = "1108588077900898414";

const PRESET_PID: Record<PresetKey, number> = {
    twitch: 10001,
    watching: 10002,
    spotify: 10003,
    playstation: 10004,
    custom: 10005,
    xbox: 10006
};

type PresetKey = "twitch" | "watching" | "spotify" | "playstation" | "xbox" | "custom";
const PRESETS: PresetKey[] = ["twitch", "watching", "spotify", "playstation", "xbox", "custom"];
// Ordre de priorité des noms fixes en cas de doublon (voir uniqueNames)
const NAME_PRIORITY: PresetKey[] = ["spotify", "watching", "twitch", "playstation", "xbox", "custom"];
const CONSOLES: PresetKey[] = ["playstation", "xbox"];
// Discord met l'icône et « sur PS5 / sur Xbox » selon activity.platform
const CONSOLE_PLATFORM: Partial<Record<PresetKey, string>> = { playstation: "ps5", xbox: "xbox" };

const socketOf = (preset: PresetKey) => `FakeRPC:${preset}`;

interface Btn { id: string; text: string; url: string; }

const makeBtn = (): Btn => ({ id: crypto.randomUUID(), text: "", url: "" });

interface Profile {
    enabled: boolean;
    appId: string;
    name: string;
    details: string;
    state: string;
    url: string;
    image: string;
    smallImage: string;
    buttons: Btn[];
    elapsed: string;
    duration: string;
    track: string;
    psMode: "live" | "play";
    /** Infos du morceau lues sur open.spotify.com (mode Spotify natif) */
    sp: Pick<SpotifyTrackMeta, "trackId" | "artistIds" | "albumName" | "albumId"> | null;
}

// Discord n'accepte que 2 boutons max par activité
const MAX_BUTTONS = 2;
// Pas plus de 3 activités en même temps (choix du user)
const MAX_ACTIVE = 3;

const activeCount = () => PRESETS.filter(k => getProfiles()[k]?.enabled).length;

// Anciennes sauvegardes avec plus de 3 profils actifs : on garde les 3
// premiers dans l'ordre de la liste
function enforceMaxActive() {
    const profiles = getProfiles();
    const on = PRESETS.filter(k => profiles[k]?.enabled);
    if (on.length <= MAX_ACTIVE) return;
    for (const k of on.slice(MAX_ACTIVE)) profiles[k].enabled = false;
    showToast({ text: `FakeRPC : ${MAX_ACTIVE} activités max en même temps, les autres ont été désactivées.`, variant: "critical" });
}

const makeProfile = (url = ""): Profile => ({
    enabled: false,
    appId: "",
    name: "",
    details: "",
    state: "",
    url,
    image: "",
    smallImage: "",
    buttons: [],
    elapsed: "",
    duration: "",
    track: "",
    psMode: "live",
    sp: null
});

const makeDefaultProfiles = (): Record<PresetKey, Profile> => ({
    twitch: makeProfile("https://www.twitch.tv/"),
    watching: makeProfile(),
    spotify: makeProfile(),
    playstation: makeProfile(),
    xbox: makeProfile(),
    custom: makeProfile()
});

// Description de chaque profil pour l'éditeur
type FieldKey = "name" | "details" | "state" | "url" | "image" | "smallImage" | "elapsed" | "duration" | "appId" | "track";
interface FieldDef { key: FieldKey; label: string; ph: string; required?: boolean; mono?: boolean; full?: boolean; }

const F = {
    details: (label = "Ligne 1"): FieldDef => ({ key: "details", label, ph: "Optionnel" }),
    state: (label = "Ligne 2"): FieldDef => ({ key: "state", label, ph: "Optionnel" }),
    image: (label = "Grande image"): FieldDef => ({ key: "image", label, ph: "Lien de l'image ou de sa page (tout site)" }),
    smallImage: { key: "smallImage", label: "Petite image", ph: "Lien d'image (optionnel)" } as FieldDef,
    elapsed: { key: "elapsed", label: "Écoulé", ph: "mm:ss", mono: true } as FieldDef,
    duration: (label = "Durée totale"): FieldDef => ({ key: "duration", label, ph: "mm:ss", mono: true })
};

// En direct / Joue : pas de barre chez Discord, une durée donne un compte à rebours
const COUNTDOWN_HINT = "Avec une durée, Discord affiche le temps restant (sablier), puis le chrono repart. Sans durée : chrono depuis l'activation.";
const BAR_HINT = "Barre « écoulé / total ». Écoulé = Durée : barre pleine figée.";

interface PresetMeta {
    label: string;
    mono: string;
    color: string;
    text: FieldDef[];
    media: FieldDef[];
    textHint?: string;
    mediaHint: string;
}

const PRESET_META: Record<PresetKey, PresetMeta> = {
    twitch: {
        label: "Twitch",
        mono: "TW",
        color: "#9146FF",
        text: [
            { key: "name", label: "Nom", ph: "Twitch" },
            { key: "url", label: "Lien de la chaîne", ph: "twitch.tv/... ou youtube.com/..." },
            F.details("Titre du stream"),
            F.state()
        ],
        media: [{ ...F.image(), full: true }, F.elapsed, F.duration()],
        textHint: "Nom « Twitch » ou « YouTube » : icône de la plateforme. Seuls les liens twitch.tv et youtube.com marchent.",
        mediaHint: COUNTDOWN_HINT
    },
    watching: {
        label: "Regarde",
        mono: "RG",
        color: "#5865F2",
        text: [F.details(), F.state()],
        media: [{ ...F.image(), full: true }, F.elapsed, F.duration()],
        textHint: "Nom fixe « Twitch », avec l'icône Twitch.",
        mediaHint: BAR_HINT
    },
    spotify: {
        label: "Spotify",
        mono: "SP",
        color: "#1DB954",
        text: [F.details("Morceau"), F.state("Artiste(s)")],
        media: [
            { key: "image", label: "Pochette", ph: "Playlist Spotify, ou image de n'importe quel site", full: true },
            F.elapsed,
            F.duration("Durée (lue sur Spotify)")
        ],
        textHint: "Rempli tout seul par le lien. Tu peux retoucher.",
        mediaHint: "Le morceau repart à zéro à la fin, comme une écoute en boucle. Pochette perso : mets ton image sur une playlist Spotify et colle le lien de la playlist. " + BAR_HINT
    },
    playstation: {
        label: "PlayStation",
        mono: "PS",
        color: "#0070D1",
        text: [{ key: "name", label: "Nom", ph: "PlayStation", full: true }, F.details(), F.state()],
        media: [F.image(), F.smallImage, F.elapsed, F.duration()],
        mediaHint: "Sans grande image : logo PlayStation. " + COUNTDOWN_HINT
    },
    xbox: {
        label: "Xbox",
        mono: "XB",
        color: "#107C10",
        text: [{ key: "name", label: "Nom", ph: "Xbox", full: true }, F.details(), F.state()],
        media: [F.image(), F.smallImage, F.elapsed, F.duration()],
        mediaHint: "Sans grande image : logo Xbox, et la petite image n'est pas affichée. " + COUNTDOWN_HINT
    },
    custom: {
        label: "Personnalisé",
        mono: "JE",
        color: "#949CF7",
        text: [{ key: "name", label: "Nom du jeu", ph: "Obligatoire", required: true, full: true }, F.details(), F.state()],
        media: [F.image(), F.smallImage, F.elapsed, F.duration()],
        mediaHint: COUNTDOWN_HINT
    }
};

const settings = definePluginSettings({
    editor: {
        type: OptionType.COMPONENT,
        component: () => <Editor />
    },
    profiles: {
        type: OptionType.CUSTOM,
        description: "Profils RPC (interne)",
        default: makeDefaultProfiles()
    },
    saves: {
        type: OptionType.CUSTOM,
        description: "Sauvegardes de profils (interne)",
        default: {} as Partial<Record<string, unknown[]>>
    },
    sinceNow: {
        type: OptionType.BOOLEAN,
        description: "Chrono \"depuis maintenant\" quand aucune durée n'est donnée",
        default: true,
        onChange: () => applyAll(true)
    }
});

function getProfiles(): Record<PresetKey, Profile> {
    const store: any = settings.store;
    const profiles = store.profiles ?? (store.profiles = makeDefaultProfiles());
    // Normalise presets et champs manquants (anciennes sauvegardes)
    for (const k of PRESETS) {
        if (!profiles[k]) {
            profiles[k] = makeProfile(k === "twitch" ? "https://www.twitch.tv/" : "");
            continue;
        }
        const p: any = profiles[k];
        // Migration : ancien champ Spotify durationMin (minutes) → duration
        if (p.durationMin !== undefined) {
            if (p.duration === undefined && p.durationMin) p.duration = String(p.durationMin);
            delete p.durationMin;
        }
        const blank: any = makeProfile();
        for (const key in blank) {
            if (p[key] === undefined) p[key] = blank[key];
        }
        // Migration ancien format (btnText/btnUrl unique) → tableau buttons
        if (!Array.isArray(p.buttons)) p.buttons = [];
        if (p.btnText) {
            p.buttons.push({ id: crypto.randomUUID(), text: p.btnText, url: p.btnUrl || "" });
            delete p.btnText;
            delete p.btnUrl;
        }
        for (const b of p.buttons) if (!b.id) b.id = crypto.randomUUID();
        // Spotify : jamais de boutons (le vrai n'en a pas)
        if (k === "spotify" && p.buttons.length) p.buttons = [];
        // Spotify : jamais d'App ID non plus, seul le vrai lien compte
        if (k === "spotify" && p.appId) p.appId = "";
    }
    return profiles;
}

// Ajoute https:// si le schéma manque (Discord rejette une URL sans schéma)
function httpUrl(u: string): string {
    u = (u || "").trim();
    if (!u) return "";
    return /^https?:\/\//i.test(u) ? u : "https://" + u;
}

// "13:37" → 817 000 ms, "1:02:03" → h:m:s, "3.5" → minutes. Vide → 0.
function parseTime(s: string): number {
    s = (s || "").trim();
    if (!s) return 0;
    if (s.includes(":")) {
        const parts = s.split(":").map(x => parseFloat(x) || 0);
        return parts.reduce((acc, x) => acc * 60 + x, 0) * 1000;
    }
    return (parseFloat(s.replace(",", ".")) || 0) * 60_000;
}

// ID de morceau depuis un lien open.spotify.com, spotify:track:xxx ou l'ID brut
function parseTrackId(s: string): string | undefined {
    s = (s || "").trim();
    const m = s.match(/track[/:]([A-Za-z0-9]{22})/) ?? s.match(/^([A-Za-z0-9]{22})$/);
    return m?.[1];
}

// Vrai morceau : lien reconnu ET infos lues sur open.spotify.com pour ce lien
function hasRealTrack(p: Profile): boolean {
    const id = parseTrackId(p.track);
    return !!id && p.sp?.trackId === id;
}

const assetCache = new Map<string, string>();

// Un seul message par lien (applyAll reconstruit tout à chaque modif)
const failedImages = new Set<string>();
function imageFailed(key: string, reason: string) {
    console.warn("[FakeRPC] image non chargée :", key, reason);
    if (failedImages.has(key)) return;
    failedImages.add(key);
    showToast({ text: `Image non chargée (${reason}). Mets le lien de l'image, ou d'une page publique qui la montre.`, variant: "critical" });
}

// Les liens de pièces jointes Discord sont signés et expirent (~24 h) :
// l'image disparaîtra alors chez les autres.
const warnedExpiring = new Set<string>();
function warnExpiring(url: string) {
    if (!/^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\//i.test(url) || !/[?&]ex=/.test(url)) return;
    if (warnedExpiring.has(url)) return;
    warnedExpiring.add(url);
    showToast({ text: "Lien de pièce jointe Discord : il expire au bout d'environ 24 h. Prends plutôt un autre hébergeur.", variant: "critical" });
}

// imgur.com/abc (page) → i.imgur.com/abc.png directement, sans requête
function directImageUrl(u: string): string {
    u = u.trim();
    const page = u.match(/^(?:https?:\/\/)?(?:www\.|m\.)?imgur\.com\/([A-Za-z0-9]{5,10})(?:[?#].*)?$/i);
    if (page) return `https://i.imgur.com/${page[1]}.png`;
    const direct = u.match(/^(?:https?:\/\/)?i\.imgur\.com\/([A-Za-z0-9]{5,10})(?:[?#].*)?$/i);
    if (direct) return `https://i.imgur.com/${direct[1]}.png`;
    return /^[a-z]+:\/\//i.test(u) || !/^[\w.-]+\.[a-z]{2,}\//i.test(u) ? u : "https://" + u;
}

// Images de n'importe quel site : lien direct, ou lien de page (son
// image principale est retrouvée par native.ts), puis passage par le proxy
// d'images de Discord (mp:external/...).
async function getAsset(key: string, appId: string): Promise<string | undefined> {
    if (!key) return undefined;
    // Déjà un asset résolu (mp:, spotify:, youtube:, twitch:) : tel quel
    if (/^(mp|spotify|youtube|twitch):/i.test(key)) return key;
    const original = key.trim();
    const cacheKey = `${appId}|${original}`;
    const cached = assetCache.get(cacheKey);
    if (cached) return cached;
    let url = directImageUrl(original);
    if (/^https?:\/\//i.test(url)) {
        warnExpiring(url);
        // Partie native trop ancienne : on garde le lien tel quel
        const resolveImage = /^https:\/\/i\.imgur\.com\//i.test(url) ? null : nativeFn("resolveImageUrl");
        if (resolveImage) {
            // Une image qui rate ne doit jamais faire tomber toute la carte
            try {
                const res = await resolveImage(url);
                if ("error" in res) {
                    imageFailed(original, res.error);
                    return undefined;
                }
                url = res.url;
            } catch (e) {
                console.warn("[FakeRPC] résolution d'image", e);
            }
        }
    }
    try {
        const id = (await ApplicationAssetUtils.fetchAssetIds(appId, [url]))[0];
        if (id) assetCache.set(cacheKey, id);
        else imageFailed(original, "Discord a refusé l'image");
        return id;
    } catch (e) {
        console.error("[FakeRPC] asset", e);
        imageFailed(original, "Discord a refusé l'image");
        return undefined;
    }
}

const typeOf = (preset: PresetKey, p: Profile): ActivityType => {
    switch (preset) {
        case "twitch": return ActivityType.STREAMING;
        case "watching": return ActivityType.WATCHING;
        case "spotify": return ActivityType.LISTENING;
        case "playstation":
        case "xbox": return p.psMode === "play" ? ActivityType.PLAYING : ActivityType.STREAMING;
        default: return ActivityType.PLAYING;
    }
};

const baseName = (preset: PresetKey, p: Profile): string => {
    switch (preset) {
        case "twitch": return p.name.trim() || "Twitch";
        case "watching": return "Twitch";
        case "spotify": return "Spotify";
        case "playstation": return p.name.trim() || "PlayStation";
        case "xbox": return p.name.trim() || "Xbox";
        default: return p.name.trim() || "Jeu";
    }
};

// Discord fusionne à l'affichage deux activités de même nom (tous types
// confondus). On rend les noms uniques avec des espaces de largeur nulle,
// invisibles. Les noms fixes (Spotify, Regarde Twitch) gardent la priorité
// car leur icône dépend du nom exact.
function uniqueNames(profiles: Record<PresetKey, Profile>): Partial<Record<PresetKey, string>> {
    const seen = new Set<string>();
    const out: Partial<Record<PresetKey, string>> = {};
    for (const preset of NAME_PRIORITY) {
        const p = profiles[preset];
        if (!p.enabled) continue;
        // Coupé à 120 : les espaces invisibles ajoutés doivent survivre à
        // la limite de 128 caractères (sinon les noms redeviennent égaux)
        let name = cut(baseName(preset, p), 120);
        while (seen.has(name)) name += "​";
        seen.add(name);
        out[preset] = name;
    }
    return out;
}

// Instant de référence des chronos par preset : fixé à l'activation ou à
// la modif des champs de temps, pour que réappliquer un AUTRE preset ne
// remette pas toutes les barres à zéro.
const anchors = new Map<PresetKey, number>();
const anchorOf = (preset: PresetKey) => {
    let a = anchors.get(preset);
    if (a == null) anchors.set(preset, a = Date.now());
    return a;
};

async function buildActivity(preset: PresetKey, p: Profile, name: string): Promise<any> {
    // Spotify : uniquement une vraie écoute (vrai lien), sinon rien
    if (preset === "spotify")
        return hasRealTrack(p) && UserStore.getCurrentUser()?.id ? await buildRealSpotify(p) : null;

    const act: any = {
        type: typeOf(preset, p),
        flags: 1 << 0,
        name,
        details: p.details,
        state: p.state,
        created_at: anchorOf(preset)
    };
    // Sans App ID : pas d'application_id du tout (voir point 1 en tête).
    // Un App ID bidon fait spammer Discord en 404 : seulement un vrai.
    if (p.appId.trim()) act.application_id = p.appId.trim();

    if (act.type === ActivityType.STREAMING) {
        // Doc officielle : seuls les liens twitch.tv et youtube.com marchent
        // (sinon la carte retombe en « Joue »). Même test que CustomRPC.
        const u = httpUrl(p.url);
        act.url = /^https?:\/\/(www\.|m\.)?(twitch\.tv|youtube\.com)\/\S+/i.test(u) && u.length <= 512
            ? u
            : "https://www.twitch.tv/discord";
    }
    const platform = CONSOLE_PLATFORM[preset];
    if (platform) act.platform = platform; // icône console sur la carte

    const assetApp = act.application_id ?? ASSET_APP_ID;

    const large = await getAsset(p.image, assetApp);
    if (large) act.assets = { ...act.assets, large_image: large };
    const small = await getAsset(p.smallImage, assetApp);
    if (small) act.assets = { ...act.assets, small_image: small };

    // Chrono / barre de progression
    const anchor = anchorOf(preset);
    const dur = parseTime(p.duration);
    const elapsed = dur > 0 ? Math.min(parseTime(p.elapsed), dur) : parseTime(p.elapsed);
    if (dur > 0) {
        const start = anchor - elapsed;
        act.timestamps = { start, end: start + dur };
    } else if (elapsed > 0 || settings.store.sinceNow) {
        act.timestamps = { start: anchor - elapsed };
    }

    // Même format que le client Discord : buttons = libellés (1 à 32 car.),
    // liens dans metadata.button_urls (1 à 512 car.)
    const btns = (p.buttons || [])
        .filter(b => b.text.trim() && (httpUrl(b.url) || "x").length <= 512)
        .slice(0, MAX_BUTTONS);
    if (btns.length) {
        act.buttons = btns.map(b => cut(b.text.trim(), 32));
        act.metadata = { ...act.metadata, button_urls: btns.map(b => httpUrl(b.url) || "https://discord.com") };
    }

    for (const k in act) {
        if (k === "type" || k === "flags") continue;
        if (!act[k] || act[k].length === 0) delete act[k];
    }

    // Chez les autres, Discord met un compte à rebours (sablier) quand la fin
    // est après created_at (fixé par le serveur), sauf pour Écoute. Ton propre
    // profil lit l'activité locale, sans ce calcul : on le reproduit pour que
    // tu voies la même chose. Non énumérable = jamais envoyé au serveur.
    if (act.timestamps?.end > Date.now() && act.type !== ActivityType.LISTENING)
        Object.defineProperty(act.timestamps, "isCountDown", { value: true, enumerable: false });

    clampActivity(act);
    act[FAKE] = true;
    return act;
}

// Limites du serveur (docs.discord.food) : au-delà, la présence risque
// d'être refusée en entier.
function cut(s: string, max: number): string {
    return s.length > max ? s.slice(0, max - 3) + "..." : s;
}

function clampActivity(act: any) {
    for (const k of ["name", "details", "state"])
        if (typeof act[k] === "string") act[k] = cut(act[k], 128);
    const a = act.assets;
    if (!a) return;
    for (const k of ["large_text", "small_text"])
        if (typeof a[k] === "string") a[k] = cut(a[k], 128);
    for (const k of ["large_image", "small_image"]) {
        if (typeof a[k] === "string" && a[k].length > 313) {
            console.warn(`[FakeRPC] ${k} trop long (${a[k].length} > 313), retiré :`, a[k]);
            showToast({ text: "Lien d'image trop long pour Discord (313 caractères max) : prends un lien plus court.", variant: "critical" });
            delete a[k];
        }
    }
}

const fmtTime = (ms: number) => {
    const t = Math.round(ms / 1000);
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};

// Pochette : "spotify:<hash>", hash brut ou URL i.scdn.co/image/<hash>
function spotifyCover(image: string): string | undefined {
    if (image.startsWith("spotify:")) return image;
    const hash = image.match(/^([a-f0-9]{40})$/i)?.[1] ?? image.match(/i\.scdn\.co\/image\/([a-f0-9]+)/i)?.[1];
    return hash ? `spotify:${hash}` : undefined;
}

// Réplique EXACTE de SpotifyStore.getActivity() de Discord (mêmes champs,
// mêmes formats) : party "spotify:<ton id>" = reconnue comme Spotify partout
// (icône, liste des membres, « Écouter ensemble »), sync_id = morceau de
// « Écouter sur Spotify », metadata = titre/artistes/album cliquables.
// Pas d'application_id, pas de created_at, pas de boutons : comme le vrai.
// Seul le vrai lien du morceau compte.
let loopTimer: ReturnType<typeof setTimeout> | undefined;

// Le serveur peut refuser une activité Spotify « native ». On vérifie ce
// qu'il a gardé (il renvoie nos sessions via SESSIONS_REPLACE) et on
// retire des champs par paliers jusqu'à ce que la carte passe :
// 0 = complet, 1 = sans sync_id/metadata. Jamais sans party : pas de
// carte Spotify « simple », c'est une vraie écoute ou rien.
const SPOTIFY_LEVELS = ["complet", "sans morceau lié"];
let spotifyLevel = 0;
let spotifySentAt = 0;
let lastSessionsAt = 0;
let spotifyCheckTimer: ReturnType<typeof setTimeout> | undefined;

const isOurSpotify = (a: any) => a?.type === ActivityType.LISTENING && a?.name === "Spotify";

// Ce que le serveur a gardé de notre carte Spotify
function spotifyOnServer(): "absent" | "sans icône" | "complète" | "?" {
    const session = SessionsStore.getSession?.();
    if (!session) return "?";
    const srv = (session.activities ?? []).find(isOurSpotify);
    if (!srv) return "absent";
    return String(srv.party?.id ?? "").startsWith("spotify:") ? "complète" : "sans icône";
}

function resetSpotifyLevel() {
    spotifyLevel = 0;
}

function scheduleSpotifyCheck() {
    clearTimeout(spotifyCheckTimer);
    spotifySentAt = Date.now();
    spotifyCheckTimer = setTimeout(checkSpotify, 10_000);
}

function checkSpotify() {
    if (!lastActs.has("spotify")) return;
    const sent: any[] = SelfPresenceStore.getLocalPresence?.()?.activities ?? [];
    if (!sent.some(isOurSpotify)) {
        console.warn("[FakeRPC] Spotify non envoyé : patch SelfPresenceStore pas appliqué ?", sent);
        showToast({ text: "FakeRPC : Spotify bloqué dans Discord (patch non appliqué). Lance le Diagnostic.", variant: "critical" });
        return;
    }
    // Pas de retour du serveur depuis l'envoi : impossible de conclure
    if (lastSessionsAt < spotifySentAt) {
        console.info("[FakeRPC] Spotify : pas encore de retour du serveur");
        return;
    }
    const srv = spotifyOnServer();
    if (srv === "sans icône") {
        console.warn("[FakeRPC] le serveur a gardé Spotify mais retiré party/sync_id (plus d icône)", SessionsStore.getSession?.()?.activities);
        showToast({ text: "Le serveur a retiré la partie Spotify (icône). Lie un compte Spotify dans Paramètres > Connexions.", variant: "critical" });
        return;
    }
    const server: any[] = SessionsStore.getSession?.()?.activities ?? [];
    if (server.some(isOurSpotify)) {
        console.info(`[FakeRPC] Spotify accepté par le serveur (mode ${SPOTIFY_LEVELS[spotifyLevel]})`);
        if (spotifyLevel > 0)
            showToast({ text: `Spotify accepté en mode « ${SPOTIFY_LEVELS[spotifyLevel]} »`, variant: "success" });
        return;
    }
    if (spotifyLevel < SPOTIFY_LEVELS.length - 1) {
        spotifyLevel++;
        console.warn(`[FakeRPC] Spotify refusé par le serveur, essai en mode « ${SPOTIFY_LEVELS[spotifyLevel]} »`, server);
        applyAll();
    } else {
        console.warn("[FakeRPC] Spotify refusé par le serveur même sans morceau lié", server);
        showToast({ text: "Spotify refusé par le serveur. Lance le Diagnostic.", variant: "critical" });
    }
}

// Pochette : Spotify (spotify:<hash>, hash, i.scdn.co) ou n'importe quelle
// image de n'importe quel site via le proxy d'images de Discord (mp:external)
async function resolveCover(image: string): Promise<string | undefined> {
    return spotifyCover(image) ?? await getAsset(image, ASSET_APP_ID);
}

async function buildRealSpotify(p: Profile): Promise<any> {
    const trackId = parseTrackId(p.track)!;
    const meta = p.sp!; // garanti par hasRealTrack
    const title = p.details || "Musique";
    const act: any = {
        type: ActivityType.LISTENING,
        name: "Spotify",
        details: title.length > 128 ? title.substring(0, 125) + "..." : title,
        state: p.state || "Artiste",
        assets: {},
        party: { id: `spotify:${UserStore.getCurrentUser().id}` },
        sync_id: trackId,
        flags: (1 << 4) | (1 << 5), // SYNC | PLAY
        metadata: {
            album_id: meta.albumId || undefined,
            artist_ids: meta.artistIds ?? [],
            type: "track",
            button_urls: []
        }
    };
    const cover = await resolveCover(p.image);
    if (cover) act.assets.large_image = cover;
    else if (p.image.trim())
        console.warn("[FakeRPC] pochette non résolue :", p.image);
    if (meta.albumName) act.assets.large_text = meta.albumName;

    // Repli si le serveur refuse la version complète (voir checkSpotify)
    if (spotifyLevel >= 1) {
        delete act.sync_id;
        delete act.metadata;
    }

    const anchor = anchorOf("spotify");
    const dur = parseTime(p.duration) || 180_000;
    const elapsed = Math.min(parseTime(p.elapsed), dur);
    const start = anchor - elapsed;
    act.timestamps = { start, end: start + dur };

    // Comme un morceau en boucle : à la fin, on relance la barre. Sauf
    // barre figée volontaire (Écoulé = Durée).
    clearTimeout(loopTimer);
    if (elapsed < dur) {
        loopTimer = setTimeout(() => {
            anchors.set("spotify", Date.now() + elapsed);
            applyAll();
        }, Math.max(1000, start + dur - Date.now() + 1000));
    }

    clampActivity(act);
    act[FAKE] = true;
    return act;
}

// Lien de page Spotify (pas une image directe) : playlist, album, morceau...
const isSpotifyPageLink = (v: string) => /(open\.spotify\.com|spotify\.link|spotify\.app\.link)\//i.test(v);

// Lien Spotify collé dans un champ image → vraie pochette « spotify:<hash> »
async function convertSpotifyImage(preset: PresetKey, key: "image" | "smallImage", link: string) {
    if (!Native) {
        showToast({ text: "Conversion indisponible ici (Vencord web).", variant: "critical" });
        return;
    }
    const res = await Native.fetchSpotifyImage(link);
    if ("error" in res) {
        showToast({ text: `Pochette : ${res.error}`, variant: "critical" });
        return;
    }
    getProfiles()[preset][key] = `spotify:${res.hash}`;
    showToast({ text: `Pochette Spotify récupérée${res.title ? ` : ${res.title}` : ""}`, variant: "success" });
}

// Pas de vrai morceau : on efface les infos et on coupe le profil Spotify
function rejectSpotify(p: Profile, text?: string): false {
    p.sp = null;
    if (p.enabled) {
        p.enabled = false;
        text = (text ? text + " " : "") + "Profil Spotify désactivé.";
    }
    if (text) showToast({ text, variant: "critical" });
    return false;
}

// Lit le morceau sur open.spotify.com et remplit le profil Spotify
async function fillFromSpotify(link: string): Promise<boolean> {
    const p = getProfiles().spotify;
    if (!link.trim()) return rejectSpotify(p);
    if (!Native)
        return rejectSpotify(p, "Lecture du lien Spotify impossible ici (partie native absente).");
    // Lien court de l'appli mobile (spotify.link/...) → vrai lien du morceau
    if (!parseTrackId(link)) {
        const full = await Native.resolveSpotifyLink(link.trim());
        if (full) p.track = link = full;
    }
    const trackId = parseTrackId(link);
    if (!trackId)
        return rejectSpotify(p, "Lien Spotify non reconnu : il faut un lien de MORCEAU (open.spotify.com/track/...).");
    const res = await Native.fetchSpotifyTrack(trackId);
    if ("error" in res) return rejectSpotify(p, `Spotify : ${res.error}.`);
    p.details = res.title;
    p.state = res.artists;
    if (res.imageHash) p.image = `spotify:${res.imageHash}`;
    if (res.durationMs) p.duration = fmtTime(res.durationMs);
    p.elapsed = "";
    p.sp = { trackId, artistIds: res.artistIds, albumName: res.albumName, albumId: res.albumId };
    anchors.delete("spotify");
    resetSpotifyLevel();
    showToast({ text: `${res.title} : ${res.artists}`, variant: "success" });
    return true;
}

// Dernière activité envoyée par preset : renvoyée telle quelle après
// START_SESSION / recalcul des flags, sans toucher aux chronos.
const lastActs = new Map<PresetKey, any>();
const revisions = new Map<PresetKey, number>();

function dispatch(preset: PresetKey, activity: any) {
    FluxDispatcher.dispatch({
        type: "LOCAL_ACTIVITY_UPDATE",
        socketId: socketOf(preset),
        pid: PRESET_PID[preset],
        activity: activity ? { ...activity } : null
    });
}

async function applyPreset(preset: PresetKey, name: string | undefined) {
    const rev = (revisions.get(preset) ?? 0) + 1;
    revisions.set(preset, rev);
    const p = getProfiles()[preset];
    let activity: any = null;
    if (p?.enabled && name) {
        ensureActivitySharing();
        try {
            activity = await buildActivity(preset, p, name);
        } catch (e) {
            console.error(`[FakeRPC] build ${preset}`, e);
        }
    } else {
        anchors.delete(preset);
    }
    if (preset === "spotify" && !(p?.enabled && hasRealTrack(p))) clearTimeout(loopTimer);
    // Une modif plus récente est partie entre-temps : on ne l'écrase pas
    if (revisions.get(preset) !== rev) return;
    if (activity) lastActs.set(preset, activity);
    else lastActs.delete(preset);
    dispatch(preset, activity);
    if (preset === "spotify") {
        if (activity) scheduleSpotifyCheck();
        else clearTimeout(spotifyCheckTimer);
    }
}

// Réapplique tout (les noms uniques dépendent de l'ensemble des presets).
// resetTimers : remet les chronos à zéro (champs de temps modifiés).
function applyAll(resetTimers = false, onlyTimer?: PresetKey) {
    if (resetTimers) anchors.clear();
    if (onlyTimer) anchors.delete(onlyTimer);
    const profiles = getProfiles();
    const names = uniqueNames(profiles);
    return Promise.all(PRESETS.map(preset => applyPreset(preset, names[preset])));
}

function redispatchAll() {
    for (const [preset, act] of lastActs) dispatch(preset, act);
}

function clearAll() {
    for (const preset of PRESETS) {
        revisions.set(preset, (revisions.get(preset) ?? 0) + 1);
        dispatch(preset, null);
    }
    lastActs.clear();
    anchors.clear();
    clearTimeout(loopTimer);
    clearTimeout(spotifyCheckTimer);
}

// Après un USER_SETTINGS_PROTO_UPDATE, Discord recalcule les flags des
// activités locales : on renvoie celles dont les flags ont été modifiés.
function restoreFlags() {
    const stored = LocalActivityStore.getApplicationActivities?.() ?? {};
    for (const [preset, act] of lastActs) {
        const cur = stored[socketOf(preset)]?.[1];
        if (cur && cur.flags !== act.flags) dispatch(preset, act);
    }
}

interface DiagRow { preset: PresetKey; name: string; local: boolean; list: boolean; sent: boolean; server: boolean | null; }

function diagnose(): DiagRow[] {
    const stored = LocalActivityStore.getApplicationActivities?.() ?? {};
    const list: any[] = LocalActivityStore.getActivities?.() ?? [];
    const sent: any[] = SelfPresenceStore.getLocalPresence?.()?.activities ?? [];
    const session = SessionsStore.getSession?.();
    const server: any[] | null = session?.activities ?? null;
    const rows: DiagRow[] = [];
    for (const [preset, act] of lastActs) {
        const same = (a: any) => a?.type === act.type && a?.name === act.name;
        rows.push({
            preset,
            name: act.name.replace(/​/g, ""),
            local: stored[socketOf(preset)] != null,
            list: list.some(same),
            sent: sent.some(same),
            server: server ? server.some(same) : null
        });
    }
    console.log("[FakeRPC] diagnostic", { rows, list, sent, server, local: stored, spotifyMode: SPOTIFY_LEVELS[spotifyLevel], spotifyServer: spotifyOnServer(), spotifyLinked: hasSpotifyLinked() });
    return rows;
}

// Interface « poste de contrôle » (le style est dans styles.css)

const cl = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(" ");

const svgProps = {
    width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true
} as const;
const IconWarn = () => <svg {...svgProps} width={14} height={14}><path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /></svg>;
const IconCheck = () => <svg {...svgProps} width={14} height={14} strokeWidth={2.4}><path d="M20 6 9 17l-5-5" /></svg>;
const IconClose = () => <svg {...svgProps}><path d="M18 6 6 18M6 6l12 12" /></svg>;
const IconPulse = () => <svg {...svgProps}><path d="M3 12h4l3-8 4 16 3-8h4" /></svg>;
const IconHourglass = () => <svg {...svgProps} width={14} height={14}><path d="M6 2h12M6 22h12M7 2v4a5 5 0 0 0 10 0V2M7 22v-4a5 5 0 0 1 10 0v4" /></svg>;
const IconChevron = () => <svg {...svgProps}><path d="m6 9 6 6 6-6" /></svg>;
const IconBack = () => <svg {...svgProps}><path d="M15 18l-6-6 6-6" /></svg>;
const IconRefresh = () => <svg {...svgProps}><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></svg>;
const IconPlus = () => <svg {...svgProps}><path d="M12 5v14M5 12h14" /></svg>;
const IconUpload = () => <svg {...svgProps}><path d="M12 15V4M7 9l5-5 5 5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></svg>;
const IconSpinner = () => <svg {...svgProps} className="frpc-spin"><path d="M21 12a9 9 0 1 1-6.2-8.6" /></svg>;
const IconGamepad = () => <svg {...svgProps}><path d="M6 11h4M8 9v4M15 12h.01M18 10h.01" /><path d="M17.3 5H6.7a4 4 0 0 0-4 3.6l-.6 5.6A3 3 0 0 0 7.3 16l1.4-1.4A2 2 0 0 1 10.1 14h3.8a2 2 0 0 1 1.4.6l1.4 1.4a3 3 0 0 0 5.2-1.8l-.6-5.6A4 4 0 0 0 17.3 5z" /></svg>;

// Vrais logos : ceux que Discord embarque (Paramètres › Connexions), via
// son registre des plateformes, comme le plugin showConnections.
const Platforms: { get(type: string): { icon?: Record<string, string>; } | null; } = findByPropsLazy("isSupported", "getByUrl");
const PLATFORM_OF: Partial<Record<PresetKey, string>> = {
    twitch: "twitch",
    watching: "twitch",
    spotify: "spotify",
    playstation: "playstation",
    xbox: "xbox"
};

function platformIcon(preset: PresetKey, variant: string): string | undefined {
    const type = PLATFORM_OF[preset];
    if (!type) return undefined;
    try {
        const src = Platforms.get(type)?.icon?.[variant];
        return typeof src === "string" ? src : undefined;
    } catch {
        return undefined;
    }
}

// Pastille du profil : logo blanc sur la couleur de la marque
function PresetLogo({ preset }: { preset: PresetKey; }) {
    const m = PRESET_META[preset];
    const src = platformIcon(preset, "whiteSVG");
    return (
        <span className="frpc-tile" style={{ background: m.color }} aria-hidden="true">
            {src ? <img src={src} alt="" /> : preset === "custom" ? <IconGamepad /> : m.mono}
        </span>
    );
}

function Warn({ children }: { children: ReactNode; }) {
    return <div className="frpc-warn" role="status"><IconWarn /><span>{children}</span></div>;
}

// Saisie fluide : état local, enregistré à la sortie du champ ou sur Entrée
function BlurInput({ initialValue, placeholder, onCommit, onDraft, mono, ok, label, type = "text", maxLength }: {
    initialValue: string;
    placeholder: string;
    onCommit(value: string): void;
    /** Valeur en cours de frappe, pour l'aperçu (undefined = plus de brouillon) */
    onDraft?(value: string | undefined): void;
    mono?: boolean;
    ok?: boolean;
    label?: string;
    type?: string;
    maxLength?: number;
}) {
    const [value, setValue] = useState(initialValue);
    // Le champ n'est jamais recréé (sinon il perd le focus au clic et il
    // faut cliquer deux fois) : il reprend la valeur enregistrée seulement
    // quand on n'est pas en train d'écrire dedans (ex. remplissage Spotify).
    const focused = React.useRef(false);
    React.useEffect(() => {
        if (!focused.current) setValue(initialValue);
    }, [initialValue]);
    const commit = () => {
        focused.current = false;
        if (value !== initialValue) setTimeout(() => onCommit(value), 0);
        else onDraft?.(undefined);
    };
    return (
        <input
            className={cl("frpc-input", mono && "mono", ok && "ok")}
            type={type}
            aria-label={label}
            placeholder={placeholder}
            value={value}
            maxLength={maxLength}
            spellCheck={false}
            onChange={e => { setValue(e.currentTarget.value); onDraft?.(e.currentTarget.value); }}
            onFocus={() => { focused.current = true; }}
            onBlur={commit}
            onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
        />
    );
}

// Choix d'un fichier image sur le PC (null si annulé)
function pickImageFile(): Promise<File | null> {
    return new Promise(resolve => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/png,image/jpeg,image/gif,image/webp";
        input.onchange = () => resolve(input.files?.[0] ?? null);
        input.addEventListener("cancel", () => resolve(null));
        input.click();
    });
}

// Image du PC → lien public (catbox.moe, via native.ts), utilisable par Discord
async function uploadFromPc(file: File): Promise<string | null> {
    const upload = nativeFn("uploadImage");
    if (!upload) {
        if (!Native) showToast({ text: "Import impossible ici (partie native absente).", variant: "critical" });
        return null;
    }
    if (file.size > 10 * 1024 * 1024) {
        showToast({ text: "Image trop lourde : 10 Mo maximum.", variant: "critical" });
        return null;
    }
    const res = await upload(new Uint8Array(await file.arrayBuffer()), file.name, file.type);
    if ("error" in res) {
        showToast({ text: `Import raté : ${res.error}`, variant: "critical" });
        return null;
    }
    showToast({ text: "Image mise en ligne.", variant: "success" });
    return res.url;
}

function Field({ def, value, onCommit, onDraft, ok }: {
    def: FieldDef;
    value: string;
    onCommit(v: string): void;
    onDraft?(v: string | undefined): void;
    ok?: boolean;
}) {
    const [busy, setBusy] = useState(false);
    const isImage = def.key === "image" || def.key === "smallImage";
    const input = <BlurInput initialValue={value} placeholder={def.ph} onCommit={onCommit} onDraft={onDraft} mono={def.mono} ok={ok} type={def.key === "url" || def.key === "track" ? "url" : "text"} />;
    return (
        <label className={cl("frpc-field", def.full && "full")}>
            <span className="frpc-label">
                {def.label}
                {def.required && <span className="frpc-req" aria-hidden="true">*</span>}
            </span>
            {isImage
                ? (
                    <div className="frpc-input-row">
                        {input}
                        <button type="button" className="frpc-btn frpc-icon-btn" disabled={busy}
                            aria-label={`${def.label} : importer depuis le PC`}
                            title="Importer depuis le PC (mise en ligne sur catbox.moe, lien public)"
                            onClick={async e => {
                                e.preventDefault();
                                const file = await pickImageFile();
                                if (!file) return;
                                setBusy(true);
                                try {
                                    const url = await uploadFromPc(file);
                                    if (url) await onCommit(url);
                                } finally {
                                    setBusy(false);
                                }
                            }}>
                            {busy ? <IconSpinner /> : <IconUpload />}
                        </button>
                    </div>
                )
                : input}
        </label>
    );
}

function Switch({ on, disabled, label, onToggle }: { on: boolean; disabled?: boolean; label: string; onToggle(): void; }) {
    return (
        <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
            className={cl("frpc-switch", on && "on")} onClick={onToggle}>
            <span />
        </button>
    );
}

const kindLabel = (preset: PresetKey, p: Profile): string => {
    switch (preset) {
        case "twitch": return "En direct";
        case "watching": return "Regarde";
        case "spotify": return "Écoute";
        case "playstation": return p.psMode === "play" ? "Joue sur PS5" : "En direct";
        case "xbox": return p.psMode === "play" ? "Joue sur Xbox" : "En direct";
        default: return "Joue";
    }
};

const spotifyLocked = (preset: PresetKey, p: Profile) => preset === "spotify" && !p.enabled && !hasRealTrack(p);

// Même format que Discord : m:ss, ou h:mm:ss au-delà d'une heure
function fmtClock(ms: number): string {
    const t = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// Clé d'asset → URL affichable (comme getAssetImage de Discord)
function assetUrl(key: string | undefined, appId?: string): string | undefined {
    if (!key) return undefined;
    if (key.startsWith("mp:")) return `https://media.discordapp.net/${key.slice(3)}`;
    if (key.startsWith("spotify:")) return `https://i.scdn.co/image/${key.slice(8)}`;
    if (appId && !key.includes(":")) return `https://cdn.discordapp.com/app-assets/${appId}/${key}.png`;
    return undefined;
}

// Brouillons de l'éditeur : ce qui est tapé mais pas encore envoyé.
// Clés = champ du profil, ou « btn:<id>:text|url » pour les boutons.
type Drafts = Record<string, string>;

// La carte telle que les autres la voient. Lit l'activité réellement
// envoyée (lastActs) quand le profil est actif, sinon les champs du profil,
// et par-dessus ce qui est en train d'être tapé (mise à jour en direct).
function Preview({ preset, p, now, draft }: { preset: PresetKey; p: Profile; now: number; draft: Drafts; }) {
    const act = p.enabled ? lastActs.get(preset) : undefined;
    const live = !!act;
    const has = (k: string) => draft[k] !== undefined;
    const type: ActivityType = act?.type ?? typeOf(preset, p);
    const name = has("name")
        ? cut(baseName(preset, { ...p, name: draft.name }), 120)
        : String(act?.name ?? baseName(preset, p)).replace(/​/g, "");
    const platform = CONSOLE_PLATFORM[preset];
    const meta = PRESET_META[preset];

    let header = "Joue";
    if (type === ActivityType.STREAMING) header = `En direct sur ${/^(twitch|youtube)$/i.test(name) ? name : "Twitch"}`;
    else if (type === ActivityType.LISTENING) header = `Écoute ${name}`;
    else if (type === ActivityType.WATCHING) header = `Regarde ${name}`;
    else if (platform === "ps5") header = "Joue sur PS5";
    else if (platform === "xbox") header = "Joue sur Xbox";

    const details: string = has("details") ? cut(draft.details, 128) : act?.details ?? p.details;
    const state: string = has("state") ? cut(draft.state, 128) : act?.state ?? p.state;
    const isSpotify = preset === "spotify";
    const lines = isSpotify
        ? [details || "Morceau", state && `par ${state}`, p.sp?.albumName && `sur ${p.sp.albumName}`]
        : [name, details, state];

    const appId = act?.application_id;
    const large = assetUrl(act?.assets?.large_image, appId);
    const small = assetUrl(act?.assets?.small_image, appId);
    // Discord : console sans grande image = logo de la console (Xbox masque la petite)
    const consoleLogo = !large && platform;
    // Les mêmes images que Discord met à la place (customPNG Xbox, lightPNG PS)
    const consoleArt = consoleLogo ? platformIcon(preset, platform === "xbox" ? "customPNG" : "lightPNG") : undefined;
    const showSmall = small && !(consoleLogo && platform === "xbox");

    // Temps en cours de frappe : chrono simulé depuis le début de la saisie
    const draftAnchor = React.useRef<number | undefined>(undefined);
    let ts: any = act?.timestamps;
    if (has("elapsed") || has("duration")) {
        const anchor = draftAnchor.current ??= now;
        const dur = parseTime(draft.duration ?? p.duration) || (preset === "spotify" ? 180_000 : 0);
        const elapsed = dur > 0 ? Math.min(parseTime(draft.elapsed ?? p.elapsed), dur) : parseTime(draft.elapsed ?? p.elapsed);
        const start = anchor - elapsed;
        ts = dur > 0
            ? { start, end: start + dur, isCountDown: type !== ActivityType.LISTENING && start + dur > anchor }
            : elapsed > 0 || settings.store.sinceNow ? { start } : undefined;
    } else {
        draftAnchor.current = undefined;
    }
    const bar = (type === ActivityType.LISTENING || type === ActivityType.WATCHING) && ts?.start != null && ts?.end != null;
    let timer: { text: string; countdown: boolean; } | null = null;
    if (!bar && ts?.start != null) {
        const countdown = !!ts.isCountDown && ts.end > now;
        timer = countdown
            ? { text: `${fmtClock(ts.end - now)} restant`, countdown }
            : { text: `${fmtClock((ts.isCountDown || ts.end == null ? now : Math.min(ts.end, now)) - ts.start)} écoulé`, countdown };
    }

    // Mêmes règles que buildActivity (texte non vide, lien ≤ 512, 2 max, 32 car.)
    const buttons: string[] = isSpotify
        ? ["Écouter ensemble", "Écouter sur Spotify"]
        : p.buttons
            .map(b => ({ text: (draft[`btn:${b.id}:text`] ?? b.text).trim(), url: draft[`btn:${b.id}:url`] ?? b.url }))
            .filter(b => b.text && (httpUrl(b.url) || "x").length <= 512)
            .slice(0, MAX_BUTTONS)
            .map(b => cut(b.text, 32));

    return (
        <section className="frpc-preview" aria-label="Aperçu">
            <div className="frpc-preview-head">
                <h3 className="frpc-eyebrow">Ce que voient les autres</h3>
                <span className={cl("frpc-status", live && "on")}>{live ? "Actif" : p.enabled ? "En cours d'envoi" : "Désactivé"}</span>
            </div>
            <div className={cl("frpc-card", !live && "off")}>
                <span className="frpc-card-head">{header}</span>
                <div className="frpc-card-body">
                    {(large || consoleLogo) && (
                        <div className="frpc-art">
                            {large
                                ? <img src={large} alt="" />
                                : consoleArt
                                    ? <img src={consoleArt} alt="" />
                                    : <div className="frpc-art-tile" style={{ background: meta.color }}>{meta.mono}</div>}
                            {showSmall && <img className="frpc-art-small" src={small} alt="" />}
                        </div>
                    )}
                    <div className="frpc-card-lines">
                        {lines.filter(Boolean).map((l, i) => (
                            <span key={i} className={i === 0 ? "frpc-card-title" : "frpc-card-sub"}>{l}</span>
                        ))}
                        {timer && (
                            <span className="frpc-timer">
                                {timer.countdown && <IconHourglass />}
                                {timer.text}
                            </span>
                        )}
                    </div>
                </div>
                {bar && (
                    <div className="frpc-bar">
                        <div className="frpc-bar-track">
                            <div className="frpc-bar-fill" style={{ width: `${Math.min(100, Math.max(0, (now - ts.start) / (ts.end - ts.start) * 100))}%` }} />
                        </div>
                        <div className="frpc-bar-times">
                            <span>{fmtClock(Math.min(now, ts.end) - ts.start)}</span>
                            <span>{fmtClock(ts.end - ts.start)}</span>
                        </div>
                    </div>
                )}
                {buttons.length > 0 && (
                    <div className="frpc-card-btns">{buttons.map((b, i) => <span key={i}>{b}</span>)}</div>
                )}
            </div>
        </section>
    );
}

// Boutons perso (max 2). Modifs par id : supprimer une ligne ne décale
// pas les saisies en cours.
function ButtonsSection({ preset, p, onChange, setDraft }: {
    preset: PresetKey;
    p: Profile;
    onChange(): void;
    setDraft(key: string, v: string | undefined): void;
}) {
    const edit = async (id: string, key: "text" | "url", v: string) => {
        const b = getProfiles()[preset].buttons.find(x => x.id === id);
        if (b) { b[key] = v; await applyAll(); }
        setDraft(`btn:${id}:${key}`, undefined);
        onChange();
    };
    const hasBtn = p.buttons.some(b => b.text.trim());
    return (
        <section className="frpc-section">
            <div className="frpc-section-head">
                <h3 className="frpc-eyebrow">Boutons</h3>
                <span className="frpc-count">{p.buttons.length} / {MAX_BUTTONS}</span>
            </div>
            {p.buttons.map(b => (
                <div key={b.id} className="frpc-btn-row">
                    <BlurInput label="Texte du bouton" placeholder="Texte (32 max)" maxLength={32} initialValue={b.text}
                        onCommit={v => edit(b.id, "text", v)} onDraft={v => setDraft(`btn:${b.id}:text`, v)} />
                    <BlurInput label="Lien du bouton" type="url" placeholder="https://..." initialValue={b.url}
                        onCommit={v => edit(b.id, "url", v)} onDraft={v => setDraft(`btn:${b.id}:url`, v)} />
                    <button type="button" className="frpc-btn frpc-icon-btn" aria-label="Retirer ce bouton"
                        onClick={() => {
                            const list = getProfiles()[preset].buttons;
                            const i = list.findIndex(x => x.id === b.id);
                            if (i !== -1) list.splice(i, 1);
                            applyAll();
                            onChange();
                        }}>
                        <IconClose />
                    </button>
                </div>
            ))}
            {p.buttons.length < MAX_BUTTONS && (
                <div>
                    <button type="button" className="frpc-btn ghost" onClick={() => { getProfiles()[preset].buttons.push(makeBtn()); onChange(); }}>
                        <IconPlus /> Ajouter un bouton
                    </button>
                </div>
            )}
            {hasBtn && !p.appId.trim() && (
                <Warn>Sans App ID, les autres voient les boutons mais ne peuvent pas les ouvrir (Discord retrouve le lien grâce à l'App ID). Ajoute-en un dans « Avancé ».</Warn>
            )}
        </section>
    );
}

// Enregistre un champ, avec les traitements spéciaux (lien Spotify, pochette)
async function commitField(preset: PresetKey, key: FieldKey, v: string) {
    (getProfiles()[preset] as any)[key] = v;
    if (preset === "spotify" && key === "track") await fillFromSpotify(v);
    if ((key === "image" || key === "smallImage") && isSpotifyPageLink(v))
        await convertSpotifyImage(preset, key, v);
    const timeField = key === "elapsed" || key === "duration";
    await applyAll(false, timeField ? preset : undefined);
}

function toggleProfile(preset: PresetKey) {
    const p = getProfiles()[preset];
    if (spotifyLocked(preset, p)) {
        showToast({ text: "Colle d'abord un vrai lien de morceau Spotify (open.spotify.com/track/...).", variant: "critical" });
        return;
    }
    if (!p.enabled && activeCount() >= MAX_ACTIVE) {
        showToast({ text: `${MAX_ACTIVE} activités max en même temps : désactive-en une d'abord.`, variant: "critical" });
        return;
    }
    p.enabled = !p.enabled;
    if (preset === "spotify") resetSpotifyLevel();
    applyAll(false, preset);
}

// Sauvegardes : plusieurs versions par profil (jeux, morceaux, streams),
// chargées en un clic. Tout le profil sauf « actif ».
interface Save { id: string; name: string; data: Partial<Profile>; }
const MAX_SAVES = 20;
const SAVE_KEYS = (Object.keys(makeProfile()) as Array<keyof Profile>).filter(k => k !== "enabled");

function getSaves(preset: PresetKey): Save[] {
    const all: any = (settings.store as any).saves ?? {};
    return Array.isArray(all[preset]) ? all[preset] : [];
}

function setSaves(preset: PresetKey, list: Save[]) {
    const store: any = settings.store;
    store.saves = { ...(store.saves ?? {}), [preset]: list };
}

const clone = <T,>(v: T): T => v === undefined ? v : JSON.parse(JSON.stringify(v));

function snapshot(p: Profile): Partial<Profile> {
    const data: any = {};
    for (const k of SAVE_KEYS) data[k] = clone(p[k]);
    return data;
}

// Comparaison sans les id internes des boutons
const comparable = (d: Partial<Profile>) => JSON.stringify(SAVE_KEYS.map(k =>
    k === "buttons" ? (d.buttons ?? []).map(b => [b.text, b.url]) : d[k] ?? null));

function defaultSaveName(preset: PresetKey, p: Profile): string {
    const n = preset === "spotify" ? p.details : p.name.trim() || p.details.trim();
    return (n || PRESET_META[preset].label).slice(0, 40);
}

function saveCurrent(preset: PresetKey, raw: string) {
    const p = getProfiles()[preset];
    const name = raw.trim().slice(0, 40) || defaultSaveName(preset, p);
    const list = getSaves(preset).slice();
    const i = list.findIndex(x => x.name.toLowerCase() === name.toLowerCase());
    if (i !== -1) {
        list[i] = { ...list[i], data: snapshot(p) };
    } else {
        if (list.length >= MAX_SAVES) {
            showToast({ text: `${MAX_SAVES} sauvegardes max par profil : supprimes-en une.`, variant: "critical" });
            return;
        }
        list.push({ id: crypto.randomUUID(), name, data: snapshot(p) });
    }
    setSaves(preset, list);
    showToast({ text: `${i !== -1 ? "Remplacée" : "Sauvegardée"} : ${name}`, variant: "success" });
}

function loadSave(preset: PresetKey, save: Save) {
    const p: any = getProfiles()[preset];
    const blank: any = makeProfile();
    for (const k of SAVE_KEYS) p[k] = clone(save.data[k] ?? blank[k]);
    p.buttons = (p.buttons ?? []).map((b: Btn) => ({ ...b, id: crypto.randomUUID() }));
    if (preset === "spotify") {
        p.buttons = [];
        resetSpotifyLevel();
        // Une vieille sauvegarde sans morceau vérifié ne peut pas rester active
        if (p.enabled && !hasRealTrack(p)) p.enabled = false;
    }
    anchors.delete(preset);
    applyAll(false, preset);
}

function SavesSection({ preset, p, onChange }: { preset: PresetKey; p: Profile; onChange(): void; }) {
    const saves = getSaves(preset);
    const [name, setName] = useState("");
    const current = comparable(p);
    return (
        <section className="frpc-section">
            <div className="frpc-section-head">
                <h3 className="frpc-eyebrow">Sauvegardes</h3>
                <span className="frpc-count">{saves.length} / {MAX_SAVES}</span>
            </div>
            {saves.length > 0
                ? (
                    <div className="frpc-saves">
                        {saves.map(sv => {
                            const active = comparable(sv.data) === current;
                            return (
                                <span key={sv.id} className={cl("frpc-save", active && "on")}>
                                    <button type="button" className="frpc-save-load" aria-pressed={active}
                                        title={`Charger « ${sv.name} »`}
                                        onClick={() => { loadSave(preset, sv); onChange(); }}>
                                        {sv.name}
                                    </button>
                                    <button type="button" className="frpc-save-del" aria-label={`Supprimer « ${sv.name} »`}
                                        onClick={() => { setSaves(preset, saves.filter(x => x.id !== sv.id)); onChange(); }}>
                                        <IconClose />
                                    </button>
                                </span>
                            );
                        })}
                    </div>
                )
                : <p className="frpc-hint">Garde plusieurs versions de ce profil (jeux, morceaux, streams) et passe de l'une à l'autre en un clic.</p>}
            <form className="frpc-save-form" onSubmit={e => { e.preventDefault(); saveCurrent(preset, name); setName(""); onChange(); }}>
                <input className="frpc-input" aria-label="Nom de la sauvegarde" maxLength={40}
                    placeholder={`Nom (par défaut : ${defaultSaveName(preset, p)})`}
                    value={name} onChange={e => setName(e.currentTarget.value)} />
                <button type="submit" className="frpc-btn primary">Sauvegarder</button>
            </form>
            {saves.length > 0 && <p className="frpc-hint">Même nom = remplace la sauvegarde. Charger garde l'état actif ou non du profil.</p>}
        </section>
    );
}

function ProfileEditor({ preset, all, now, onChange }: {
    preset: PresetKey;
    all: Record<PresetKey, Profile>;
    now: number;
    onChange(): void;
}) {
    const p: Profile = all[preset] ?? makeProfile();
    const meta = PRESET_META[preset];
    const on = (k: PresetKey) => all[k]?.enabled;
    // Ce qui est tapé mais pas encore envoyé : l'aperçu le montre en direct.
    // Effacé une fois la nouvelle activité prête, pour ne jamais clignoter.
    const [draft, setDrafts] = useState<Drafts>({});
    const setDraft = (key: string, v: string | undefined) => setDrafts(d => {
        if (d[key] === v) return d;
        const next = { ...d };
        if (v === undefined) delete next[key];
        else next[key] = v;
        return next;
    });
    const commit = (key: FieldKey) => async (v: string) => {
        await commitField(preset, key, v);
        setDraft(key, undefined);
        onChange();
    };
    const field = (def: FieldDef) => (
        <Field key={def.key} def={def} value={(p[def.key] as string) ?? ""} onCommit={commit(def.key)} onDraft={v => setDraft(def.key, v)} />
    );

    const sameTwitchName = (preset === "twitch" || preset === "watching") && on("twitch") && on("watching") && baseName("twitch", all.twitch) === "Twitch";
    const ids = PRESETS.filter(k => on(k) && all[k].appId.trim()).map(k => all[k].appId.trim());
    const dupAppId = !!p.appId.trim() && ids.filter(id => id === p.appId.trim()).length > 1;
    const real = preset === "spotify" && hasRealTrack(p);

    return (
        <div className="frpc-main">
            <Preview preset={preset} p={p} now={now} draft={draft} />

            {CONSOLES.includes(preset) && (
                <div className="frpc-seg" role="group" aria-label="Mode">
                    {(["play", "live"] as const).map(mode => (
                        <button key={mode} type="button" aria-pressed={p.psMode === mode}
                            onClick={() => { getProfiles()[preset].psMode = mode; applyAll(); onChange(); }}>
                            {mode === "play" ? `Joue sur ${preset === "xbox" ? "Xbox" : "PS5"}` : "En direct"}
                        </button>
                    ))}
                </div>
            )}

            <SavesSection preset={preset} p={p} onChange={onChange} />

            {preset === "spotify" && (
                <section className="frpc-section">
                    <h3 className="frpc-eyebrow">Morceau · lien obligatoire</h3>
                    <Field key="track" ok={real}
                        def={{ key: "track", label: "Lien du morceau", ph: "open.spotify.com/track/...", full: true }}
                        value={p.track} onCommit={commit("track")} />
                    {real
                        ? <span className="frpc-check"><IconCheck /> Vérifié sur open.spotify.com · {p.details}</span>
                        : <p className="frpc-hint">Le profil se débloque quand le morceau est vérifié. Lien court de l'appli accepté (spotify.link).</p>}
                    <p className="frpc-hint">Pas de boutons perso : comme une vraie écoute, Discord ajoute « Écouter ensemble » et « Écouter sur Spotify ».</p>
                    {on("spotify") && real && !hasSpotifyLinked() && (
                        <Warn>Aucun compte Spotify lié à ton Discord : le serveur peut refuser la carte. Si le Diagnostic montre « serveur ✗ », lie un compte (gratuit suffit) dans Paramètres › Connexions.</Warn>
                    )}
                </section>
            )}

            <section className="frpc-section">
                <h3 className="frpc-eyebrow">Texte</h3>
                <div className="frpc-grid">{meta.text.map(field)}</div>
                {meta.textHint && <p className="frpc-hint">{meta.textHint}</p>}
                {sameTwitchName && (
                    <Warn>Twitch et Regarde portent tous les deux le nom « Twitch » : la carte En direct perd l'icône Twitch. Donne-lui un autre nom.</Warn>
                )}
            </section>

            <section className="frpc-section">
                <h3 className="frpc-eyebrow">Images et temps</h3>
                <div className="frpc-grid">{meta.media.map(field)}</div>
                <p className="frpc-hint">{meta.mediaHint}</p>
                <p className="frpc-hint">Le bouton à côté d'une image importe un fichier de ton PC (png, jpg, gif, webp, 10 Mo max) : il est mis en ligne sur catbox.moe, avec un lien public et permanent.</p>
            </section>

            {preset !== "spotify" && <ButtonsSection preset={preset} p={p} onChange={onChange} setDraft={setDraft} />}

            {preset !== "spotify" && (
                <details className="frpc-details" open={dupAppId || undefined}>
                    <summary>
                        <h3 className="frpc-eyebrow">Avancé</h3>
                        <IconChevron />
                    </summary>
                    <div className="frpc-details-body">
                        {field({ key: "appId", label: "Application ID", ph: "Un App ID différent par profil", mono: true, full: true })}
                        <p className="frpc-hint">Gratuit sur discord.com/developers. Rend les boutons cliquables chez les autres et règle un « serveur ✗ » au Diagnostic.</p>
                        {dupAppId && <Warn>Un autre profil actif a le même App ID : Discord fusionne les cartes qui ont le même App ID, une seule restera.</Warn>}
                    </div>
                </details>
            )}
        </div>
    );
}

function DiagnosticView({ onBack }: { onBack(): void; }) {
    const [rows, setRows] = useState<DiagRow[]>(() => diagnose());
    const chip = (v: boolean | null) => (
        <span className={cl("frpc-chip-state", v == null ? "unk" : v ? "ok" : "ko")}>{v == null ? "?" : v ? "OK" : "✗"}</span>
    );
    const steps: Array<[keyof DiagRow, string]> = [["local", "Reçu"], ["list", "Gardé"], ["sent", "Envoyé"], ["server", "Serveur"]];
    return (
        <div className="frpc-main">
            <div className="frpc-head">
                <button type="button" className="frpc-btn ghost" onClick={onBack}><IconBack /> Profils</button>
                <button type="button" className="frpc-btn primary" onClick={() => setRows(diagnose())}><IconRefresh /> Relancer</button>
            </div>
            <p className="frpc-hint">Le trajet de chaque carte, de ton Discord jusqu'au serveur. Attends 5 secondes après une modif avant de relancer. Détail complet dans la console (Ctrl+Maj+I).</p>
            <div className="frpc-table-wrap">
                {rows.length === 0
                    ? <p className="frpc-empty">Aucun profil actif.</p>
                    : (
                        <table className="frpc-table">
                            <thead>
                                <tr>
                                    <th scope="col" className="frpc-eyebrow">Profil</th>
                                    {steps.map(([, l]) => <th key={l} scope="col" className="frpc-eyebrow">{l}</th>)}
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map(r => (
                                    <tr key={r.preset}>
                                        <th scope="row">
                                            <span className="frpc-cell-profile">
                                                <PresetLogo preset={r.preset} />
                                                <span className="frpc-row-text">
                                                    <span className="frpc-row-name">{r.name}</span>
                                                    <span className="frpc-row-kind">{PRESET_META[r.preset].label}</span>
                                                </span>
                                            </span>
                                        </th>
                                        {steps.map(([k]) => <td key={k}>{chip(r[k] as boolean | null)}</td>)}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
            </div>
            {lastActs.has("spotify") && (
                <section className="frpc-section">
                    <h3 className="frpc-eyebrow">Spotify</h3>
                    <p className="frpc-hint">Envoyé en mode « {SPOTIFY_LEVELS[spotifyLevel]} » · côté serveur : {spotifyOnServer()} · compte Spotify lié : {hasSpotifyLinked() ? "oui" : "non"}</p>
                </section>
            )}
            <p className="frpc-hint">Reçu : Discord a reçu la carte · Gardé : Discord ne l'a pas filtrée · Envoyé : elle part au serveur · Serveur : ce qu'il a gardé. « serveur ✗ » : mets un vrai App ID, différent sur chaque profil.</p>
        </div>
    );
}

function Editor() {
    const { profiles } = settings.use(["profiles"]);
    const all = (profiles ?? getProfiles()) as Record<PresetKey, Profile>;
    const [sel, setSel] = useState<PresetKey>(() => PRESETS.find(k => all[k]?.enabled) ?? "twitch");
    const [view, setView] = useState<"profils" | "diag">("profils");
    const [, bump] = React.useReducer((x: number) => x + 1, 0);
    // Horloge de l'aperçu (chrono, barre, compte à rebours)
    const [now, setNow] = useState(Date.now());
    React.useEffect(() => {
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, []);

    const active = PRESETS.filter(k => all[k]?.enabled).length;
    const full = active >= MAX_ACTIVE;
    const playing = PRESETS.filter(k => all[k]?.enabled && typeOf(k, all[k]) === ActivityType.PLAYING);

    return (
        <div className="frpc">
            <header className="frpc-head">
                <div className="frpc-head-title">
                    <span className="frpc-eyebrow">Rich Presence factice</span>
                    <h2 className="frpc-title">FakeRPC</h2>
                </div>
                <div className="frpc-head-actions">
                    <span className="frpc-pill"><span className={cl("frpc-dot", !active && "off")} />{active} / {MAX_ACTIVE} {active > 1 ? "actives" : "active"}</span>
                    {view === "profils" && (
                        <button type="button" className="frpc-btn" onClick={() => setView("diag")}><IconPulse /> Diagnostic</button>
                    )}
                </div>
            </header>

            {playing.length > 1 && (
                <Warn>Plusieurs activités « Joue » sont actives ({playing.map(k => PRESET_META[k].label).join(", ")}). Discord n'en envoie qu'une : passe les consoles en « En direct ».</Warn>
            )}

            {view === "diag"
                ? <DiagnosticView onBack={() => setView("profils")} />
                : (
                    <div className="frpc-body">
                        <nav className="frpc-rail" aria-label="Profils">
                            <h3 className="frpc-eyebrow">Profils</h3>
                            {PRESETS.map(k => {
                                const p = all[k] ?? makeProfile();
                                const m = PRESET_META[k];
                                const locked = spotifyLocked(k, p);
                                return (
                                    <div key={k} className={cl("frpc-row", sel === k && "sel")}>
                                        <button type="button" className="frpc-row-main" aria-current={sel === k ? "true" : undefined} onClick={() => setSel(k)}>
                                            <PresetLogo preset={k} />
                                            <span className="frpc-row-text">
                                                <span className="frpc-row-name">{m.label}</span>
                                                <span className={cl("frpc-row-kind", (locked || (full && !p.enabled)) && "need")}>
                                                    {locked ? "Lien requis" : full && !p.enabled ? `Max ${MAX_ACTIVE} actives` : kindLabel(k, p)}
                                                </span>
                                            </span>
                                        </button>
                                        <Switch on={p.enabled} label={`${p.enabled ? "Désactiver" : "Activer"} ${m.label}`}
                                            onToggle={() => { toggleProfile(k); if (locked) setSel(k); bump(); }} />
                                    </div>
                                );
                            })}
                            <p className="frpc-rail-note">{MAX_ACTIVE} activités max en même temps. Chaque carte garde un nom différent : Discord fusionne celles qui portent le même.</p>
                        </nav>
                        <ProfileEditor key={sel} preset={sel} all={all} now={now} onChange={bump} />
                    </div>
                )}
        </div>
    );
}

export default definePlugin({
    name: "FakeRPC",
    description: "Fake Rich Presence multi-profils : Twitch, Regarde, Spotify, PlayStation, Xbox, personnalisé.",
    authors: [{ name: "nams", id: 0n }],
    dependencies: ["UserSettingsAPI"],
    managedStyle,

    isFake,

    patches: [
        {
            // Discord cache les boutons sur TA propre présence : on les affiche
            // quand même (même patch que le plugin core CustomRPC).
            find: ".USER_PROFILE_ACTIVITY_BUTTONS),",
            replacement: {
                match: /.getId\(\)===\i.id/,
                replace: "$& && false"
            }
        },
        {
            // LocalActivityStore ignore les activités sans application_id :
            // on laisse passer les nôtres.
            find: 'displayName="LocalActivityStore"',
            replacement: {
                match: /null!=(\i)\.application_id&&\((\i)\.add\(\1\.name\)/,
                replace: "($self.isFake($1)||null!=$1.application_id)&&($2.add($1.name)"
            }
        },
        {
            // SelfPresenceStore filtre ce qui part au serveur (Écoute sans app,
            // Spotify sans vraie lecture...) : nos activités passent toujours.
            find: 'displayName="SelfPresenceStore"',
            replacement: {
                match: /\.getActivities\(\)\.filter\((\i)\)/,
                replace: ".getActivities().filter(vcFakeRpcAct=>$self.isFake(vcFakeRpcAct)||$1(vcFakeRpcAct))"
            }
        }
    ],

    flux: {
        // START_SESSION vide les activités locales : on renvoie les nôtres
        START_SESSION() {
            FluxDispatcher.wait(() => redispatchAll());
        },
        // Le serveur renvoie nos sessions (avec ce qu'il a gardé)
        SESSIONS_REPLACE() {
            lastSessionsAt = Date.now();
        },
        USER_SETTINGS_PROTO_UPDATE() {
            setTimeout(restoreFlags, 0);
        }
    },

    start() {
        ensureActivitySharing();
        enforceMaxActive();
        applyAll(true);
    },

    stop() {
        clearAll();
    },

    settings
});
