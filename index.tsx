/*
 * FakeRPC — Vencord userplugin
 * Fake Rich Presence multi-profils : Twitch (streame / En direct),
 * Regarde (Watching), Spotify (écoute, barre de progression),
 * PlayStation (joue, plateforme spoofée) et Personnalisé.
 * Tous activables en même temps (un socketId par preset), jamais deux
 * fois le même. Persiste et se réapplique après reboot / reconnexion.
 */

import { definePluginSettings } from "@api/Settings";
import { getUserSettingLazy } from "@api/UserSettings";
import definePlugin, { OptionType } from "@utils/types";
import { ActivityType } from "@vencord/discord-types/enums";
import { ApplicationAssetUtils, Button, FluxDispatcher, Forms, React, TextInput, useState } from "@webpack/common";

// Réglage Discord "Partager l'activité de jeu" : s'il est OFF, Discord
// retire TOUTES les activités rich presence de la présence (seul le
// custom status survit). Indispensable pour que le fake RPC s'affiche.
const ShowCurrentGame = getUserSettingLazy<boolean>("status", "showCurrentGame")!;

function ensureActivitySharing() {
    try {
        if (ShowCurrentGame.getSetting() === false) ShowCurrentGame.updateSetting(true);
    } catch (e) {
        console.error("[FakeRPC] showCurrentGame", e);
    }
}

// App ID valide requis pour résoudre les URLs en assets externes
// (même mécanique que le plugin core AppleMusicRichPresence)
const DEFAULT_APP_ID = "1239490006054207550";

// pid DISTINCT par preset : le handler LOCAL_ACTIVITY_UPDATE de Discord
// range les activités par (socketId, pid) ; sans pid distinct, un nouveau
// dispatch peut écraser le précédent → une seule activité visible.
const PRESET_PID: Record<PresetKey, number> = {
    twitch: 10001,
    watching: 10002,
    spotify: 10003,
    playstation: 10004,
    custom: 10005
};

type PresetKey = "twitch" | "watching" | "spotify" | "playstation" | "custom";
const PRESETS: PresetKey[] = ["twitch", "watching", "spotify", "playstation", "custom"];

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
    durationMin: string;
}

// Discord n'accepte que 2 boutons max par activité
const MAX_BUTTONS = 2;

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
    durationMin: ""
});

const makeDefaultProfiles = (): Record<PresetKey, Profile> => ({
    twitch: makeProfile("https://www.twitch.tv/"),
    watching: makeProfile(),
    spotify: makeProfile(),
    playstation: makeProfile(),
    custom: makeProfile()
});

// Note affichée sous le titre de chaque preset (aide contextuelle courte)
const PRESET_META: Record<PresetKey, { title: string; note: string; fields: Array<{ key: keyof Profile; ph: string; }>; }> = {
    twitch: {
        title: "🟣 Twitch — \"En direct\"",
        note: "Badge violet + lien de chaîne cliquable.",
        fields: [
            { key: "name", ph: "Nom affiché / jeu (obligatoire)" },
            { key: "details", ph: "Titre du stream" },
            { key: "url", ph: "Lien de ta chaîne (twitch.tv/…)" },
            { key: "image", ph: "Grande image (URL, optionnel)" },
            { key: "appId", ph: "Application ID (avancé, optionnel)" }
        ]
    },
    watching: {
        title: "👁 Regarde — \"Regarde Twitch\"",
        note: "Toujours « Regarde Twitch ».",
        fields: [
            { key: "details", ph: "Ligne 1 (optionnel)" },
            { key: "state", ph: "Ligne 2 (optionnel)" },
            { key: "image", ph: "Grande image (URL, optionnel)" },
            { key: "appId", ph: "Application ID (avancé, optionnel)" }
        ]
    },
    spotify: {
        title: "🟢 Spotify — \"Écoute Spotify\"",
        note: "Carte verte Spotify + barre de progression. Nom fixe « Spotify ».",
        fields: [
            { key: "details", ph: "Morceau" },
            { key: "state", ph: "Artiste" },
            { key: "image", ph: "Pochette (URL ou spotify:<hash>)" },
            { key: "durationMin", ph: "Durée du morceau en minutes (vide = 0:00)" }
        ]
    },
    playstation: {
        title: "🔵 PlayStation — \"Joue\"",
        note: "⚠️ Type « Joue » : nécessite un App ID réel pour s'afficher (le titre = nom de l'app). Crée une app sur discord.com/developers. Plateforme spoofée PS5.",
        fields: [
            { key: "name", ph: "Jeu (obligatoire)" },
            { key: "details", ph: "Ligne 1 (optionnel)" },
            { key: "state", ph: "Ligne 2 (optionnel)" },
            { key: "image", ph: "Image du jeu (URL, optionnel)" },
            { key: "smallImage", ph: "Petite image (URL, optionnel)" },
            { key: "appId", ph: "Application ID (avancé, optionnel)" }
        ]
    },
    custom: {
        title: "⚙️ Personnalisé — \"Joue\"",
        note: "⚠️ Type « Joue » : nécessite un App ID réel pour s'afficher en carte (le titre = nom de l'app).",
        fields: [
            { key: "name", ph: "Nom du jeu (obligatoire)" },
            { key: "details", ph: "Ligne 1" },
            { key: "state", ph: "Ligne 2" },
            { key: "image", ph: "Grande image (URL, optionnel)" },
            { key: "smallImage", ph: "Petite image (URL, optionnel)" },
            { key: "appId", ph: "Application ID (avancé, optionnel)" }
        ]
    }
};

const settings = definePluginSettings({
    editor: {
        type: OptionType.COMPONENT,
        description: "Profils RPC",
        component: () => <Editor />
    },
    profiles: {
        type: OptionType.CUSTOM,
        default: makeDefaultProfiles()
    },
    sinceNow: {
        type: OptionType.BOOLEAN,
        description: "Chrono \"depuis maintenant\" sur les RPC (hors Spotify qui a sa barre)",
        default: true,
        onChange: () => applyAll()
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
        // id manquant sur d'anciens boutons
        for (const b of p.buttons) if (!b.id) b.id = crypto.randomUUID();
    }
    return profiles;
}

// Ajoute https:// si le schéma manque (Discord rejette une URL sans schéma)
function httpUrl(u: string): string {
    u = (u || "").trim();
    if (!u) return "";
    return /^https?:\/\//i.test(u) ? u : "https://" + u;
}

async function getAsset(key: string, appId: string): Promise<string | undefined> {
    if (!key) return undefined;
    try {
        return (await ApplicationAssetUtils.fetchAssetIds(appId, [key]))[0];
    } catch (e) {
        console.error("[FakeRPC] asset", e);
        return undefined;
    }
}

async function buildActivity(preset: PresetKey, p: Profile): Promise<any | undefined> {
    // application_id = "0" (la chaîne, comme CustomRPC) : Discord le traite
    // comme "sans app" et affiche notre champ `name`. Un vrai app_id (fourni
    // par l'user pour ses clés d'assets) écrase le nom affiché par celui de
    // l'app. Le multi-RPC marche via socketId distinct, pas via l'app_id.
    const act: any = {
        // "0" = pas d'app (nom affiché depuis `name`). Un app_id BIDON fait
        // spammer Discord (404 en boucle) — ne mettre qu'un VRAI app_id.
        application_id: p.appId || "0",
        type: ActivityType.PLAYING,
        flags: 1 << 0,
        name: p.name,
        details: p.details,
        state: p.state,
        created_at: Date.now()
    };

    switch (preset) {
        case "twitch": {
            act.type = ActivityType.STREAMING;
            act.name = p.name || "Twitch";
            const u = httpUrl(p.url);
            act.url = /twitch\.tv\/.+/i.test(u) ? u : "https://www.twitch.tv/discord";
            break;
        }
        case "watching":
            act.type = ActivityType.WATCHING;
            act.name = "Twitch"; // toujours "Regarde Twitch"
            break;
        case "spotify": {
            // Carte verte Spotify. NE PAS mettre `id`/`session_id`/`party`/
            // `sync_id` : Discord les valide contre une VRAIE session Spotify
            // → sinon l'activité est strippée (et spam 429). flags 48 +
            // timestamps suffisent pour "Écoute Spotify" + barre de progression.
            act.type = ActivityType.LISTENING;
            act.name = "Spotify";
            act.flags = 48; // SYNC | PLAY → carte verte "Écoute Spotify"
            act.details = p.details || "Musique";
            act.state = p.state || "Artiste";
            // Pochette : "spotify:<hash>", hash i.scdn.co brut, ou URL externe
            let cover: string | undefined;
            if (p.image.startsWith("spotify:")) cover = p.image;
            else if (/^[a-f0-9]{40}$/i.test(p.image)) cover = `spotify:${p.image}`;
            else if (p.image) cover = await getAsset(p.image, p.appId || DEFAULT_APP_ID);
            act.assets = { large_text: p.details || "Spotify" };
            if (cover) act.assets.large_image = cover;
            const mins = parseFloat(p.durationMin) || 0;
            const now = Date.now();
            act.timestamps = { start: now, end: now + Math.max(0, mins) * 60_000 };
            break;
        }
        case "playstation":
            act.type = ActivityType.PLAYING;
            act.name = p.name || "PlayStation";
            act.platform = "ps5"; // spoof plateforme console (badge PS)
            break;
        // custom : PLAYING, champs bruts
    }

    // Filet : jamais de nom vide (Discord afficherait "‎ ")
    if (!act.name) act.name = "Jeu";

    if (preset !== "spotify" && settings.store.sinceNow) {
        act.timestamps = { start: Date.now() };
    }

    const btns = (p.buttons || []).filter(b => b.text).slice(0, MAX_BUTTONS);
    if (btns.length) {
        act.buttons = btns.map(b => b.text);
        act.metadata = { button_urls: btns.map(b => httpUrl(b.url) || "https://discord.com") };
    }

    // Images génériques (Spotify gère déjà sa pochette dans le switch)
    if (preset !== "spotify") {
        const assetApp = p.appId || DEFAULT_APP_ID;
        const large = await getAsset(p.image, assetApp);
        if (large) act.assets = { ...act.assets, large_image: large };
        const small = await getAsset(p.smallImage, assetApp);
        if (small) act.assets = { ...act.assets, small_image: small };
    }

    for (const k in act) {
        if (k === "type" || k === "flags") continue;
        if (!act[k] || act[k].length === 0) delete act[k];
    }

    return act;
}

async function applyPreset(preset: PresetKey) {
    const p = getProfiles()[preset];
    if (p?.enabled) ensureActivitySharing();
    const activity = p?.enabled ? (await buildActivity(preset, p)) ?? null : null;
    FluxDispatcher.dispatch({
        type: "LOCAL_ACTIVITY_UPDATE",
        activity,
        pid: PRESET_PID[preset],
        socketId: `FakeRPC:${preset}`
    });
}

function applyAll() {
    for (const preset of PRESETS) applyPreset(preset);
}

function clearAll() {
    for (const preset of PRESETS) {
        FluxDispatcher.dispatch({
            type: "LOCAL_ACTIVITY_UPDATE",
            activity: null,
            pid: PRESET_PID[preset],
            socketId: `FakeRPC:${preset}`
        });
    }
}

// Réapplique après reconnexion gateway (reboot Discord, coupure réseau) :
// sans ça les activités locales sont perdues au redémarrage.
const onConnectionOpen = () => applyAll();

// Saisie fluide : état local, commit au blur
function BlurInput({ initialValue, placeholder, onCommit }: {
    initialValue: string;
    placeholder: string;
    onCommit(value: string): void;
}) {
    const [value, setValue] = useState(initialValue);
    return (
        <TextInput
            placeholder={placeholder}
            value={value}
            onChange={setValue}
            spellCheck={false}
            onBlur={() => value !== initialValue && setTimeout(() => onCommit(value), 0)}
        />
    );
}

// Couleur d'accent par preset (bordure gauche + état actif)
const PRESET_COLOR: Record<PresetKey, string> = {
    twitch: "#9146FF",
    watching: "#5865F2",
    spotify: "#1DB954",
    playstation: "#0070D1",
    custom: "#949CF7"
};

// Label = début du placeholder (avant "(" ou "—") ; astérisque si obligatoire
const labelOf = (ph: string) => ph.split(/[(—]/)[0].trim();
const isRequired = (ph: string) => /obligatoire/i.test(ph);

const microLabel: React.CSSProperties = {
    fontSize: 11,
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: ".4px",
    color: "var(--header-secondary)",
    marginBottom: 3
};

// Champ = petit label au-dessus + input
function Field({ ph, initialValue, onCommit }: { ph: string; initialValue: string; onCommit(v: string): void; }) {
    return (
        <div>
            <div style={microLabel}>
                {labelOf(ph)}
                {isRequired(ph) && <span style={{ color: "var(--text-danger, #f23f43)", marginLeft: 4 }}>*</span>}
            </div>
            <BlurInput placeholder={ph} initialValue={initialValue} onCommit={onCommit} />
        </div>
    );
}

// Section boutons dynamique (max 2, limite Discord) avec + / ✕
function ButtonsSection({ preset, onChange }: { preset: PresetKey; onChange: () => void; }) {
    const buttons = getProfiles()[preset].buttons;
    return (
        <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--background-modifier-accent)" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                <span style={microLabel}>Boutons</span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{buttons.length}/{MAX_BUTTONS}</span>
            </div>
            {buttons.map((b, i) => (
                <div key={b.id} style={{ display: "flex", gap: 6, marginBottom: 6, alignItems: "center" }}>
                    <div style={{ flex: 1 }}>
                        <BlurInput
                            placeholder="Texte"
                            initialValue={b.text}
                            onCommit={v => { getProfiles()[preset].buttons[i].text = v; applyPreset(preset); }}
                        />
                    </div>
                    <div style={{ flex: 2 }}>
                        <BlurInput
                            placeholder="https://…"
                            initialValue={b.url}
                            onCommit={v => { getProfiles()[preset].buttons[i].url = v; applyPreset(preset); }}
                        />
                    </div>
                    <Button
                        size={Button.Sizes.SMALL}
                        color={Button.Colors.RED}
                        look={Button.Looks.OUTLINED}
                        style={{ minWidth: 34, height: 32 }}
                        onClick={() => { getProfiles()[preset].buttons.splice(i, 1); applyPreset(preset); onChange(); }}
                    >
                        ✕
                    </Button>
                </div>
            ))}
            {buttons.length < MAX_BUTTONS && (
                <Button
                    size={Button.Sizes.SMALL}
                    look={Button.Looks.LINK}
                    color={Button.Colors.PRIMARY}
                    style={{ padding: "2px 0" }}
                    onClick={() => { getProfiles()[preset].buttons.push(makeBtn()); applyPreset(preset); onChange(); }}
                >
                    + Ajouter un bouton
                </Button>
            )}
        </div>
    );
}

function Editor() {
    const { profiles } = settings.use(["profiles"]);
    const forceUpdate = React.useReducer((x: number) => x + 1, 0)[1];
    const all = profiles ?? getProfiles();

    return (
        <div>
            <Forms.FormTitle tag="h3" style={{ marginBottom: 2 }}>Rich Presence factice</Forms.FormTitle>
            <Forms.FormText style={{ color: "var(--text-muted)", marginBottom: 14 }}>
                Active un ou plusieurs profils — ils apparaissent sur ton profil et reviennent tout seuls au redémarrage.
            </Forms.FormText>

            {PRESETS.map(preset => {
                const meta = PRESET_META[preset];
                const p: Profile = all[preset] ?? makeProfile();
                const accent = PRESET_COLOR[preset];
                return (
                    <div
                        key={preset}
                        style={{
                            background: "var(--background-secondary)",
                            border: `1px solid ${p.enabled ? accent : "var(--background-modifier-accent)"}`,
                            borderLeft: `4px solid ${accent}`,
                            borderRadius: 8,
                            padding: "12px 14px",
                            marginBottom: 12,
                            opacity: p.enabled ? 1 : 0.7,
                            transition: "opacity .15s ease, border-color .15s ease"
                        }}
                    >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                            <Forms.FormTitle style={{ margin: 0, fontSize: 15 }}>{meta.title}</Forms.FormTitle>
                            <Button
                                size={Button.Sizes.SMALL}
                                color={p.enabled ? Button.Colors.RED : Button.Colors.GREEN}
                                onClick={() => {
                                    getProfiles()[preset].enabled = !p.enabled;
                                    applyPreset(preset);
                                    forceUpdate();
                                }}
                            >
                                {p.enabled ? "■ Désactiver" : "▶ Activer"}
                            </Button>
                        </div>
                        <Forms.FormText style={{ marginBottom: 12, color: "var(--text-muted)", fontSize: 12, lineHeight: 1.4 }}>
                            {meta.note}
                        </Forms.FormText>
                        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                            {meta.fields.map(f => (
                                <Field
                                    key={`${preset}-${f.key}`}
                                    ph={f.ph}
                                    initialValue={(p[f.key] as string) ?? ""}
                                    onCommit={v => {
                                        (getProfiles()[preset] as any)[f.key] = v;
                                        applyPreset(preset);
                                    }}
                                />
                            ))}
                        </div>
                        <ButtonsSection preset={preset} onChange={forceUpdate} />
                    </div>
                );
            })}

            <div
                style={{
                    background: "var(--background-secondary-alt, var(--background-secondary))",
                    borderRadius: 8,
                    padding: "12px 14px",
                    fontSize: 12,
                    color: "var(--text-muted)",
                    lineHeight: 1.6
                }}
            >
                <div style={{ ...microLabel, marginBottom: 6 }}>Bon à savoir</div>
                <div>• Le champ <b>nom</b> d'un profil actif doit être rempli (sinon carte vide).</div>
                <div>• Plusieurs profils actifs en même temps = RPC indépendants.</div>
                <div>• Images : URL directe (ou clé d'asset avec ton App ID).</div>
                <div>• Le partage d'activité s'active tout seul.</div>
                <div>• Plusieurs cartes distinctes sur ton profil = un vrai App ID par profil (discord.com/developers).</div>
            </div>
        </div>
    );
}

export default definePlugin({
    name: "FakeRPC",
    description: "Fake Rich Presence multi-profils : Twitch, Regarde, Spotify, PlayStation (plateforme spoofée), personnalisé.",
    authors: [{ name: "nams", id: 0n }],
    dependencies: ["UserSettingsAPI"],
    requiresRestart: false,

    // Discord cache les boutons sur TA propre présence — ce patch les affiche
    // quand même (même patch que le plugin core CustomRPC).
    patches: [
        {
            find: ".USER_PROFILE_ACTIVITY_BUTTONS),",
            replacement: {
                match: /.getId\(\)===\i.id/,
                replace: "$& && false"
            }
        }
    ],

    start() {
        ensureActivitySharing();
        applyAll();
        FluxDispatcher.subscribe("CONNECTION_OPEN", onConnectionOpen);
    },

    stop() {
        FluxDispatcher.unsubscribe("CONNECTION_OPEN", onConnectionOpen);
        clearAll();
    },

    settings
});
