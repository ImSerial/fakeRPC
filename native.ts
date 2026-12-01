/*
 * FakeRPC : partie native (process principal, pas de CORS).
 * Lit les balises meta publiques d'une page open.spotify.com/track/<id>
 * pour reproduire une vraie activité Spotify (titre, artistes + ID,
 * album + ID, pochette, durée).
 */

export interface SpotifyTrackMeta {
    trackId: string;
    title: string;
    /** Comme Discord : noms séparés par "; " */
    artists: string;
    artistIds: string[];
    albumName: string;
    albumId: string;
    imageHash: string;
    durationMs: number;
}

// UA de robot d'aperçu : Spotify renvoie alors les balises meta.
// Avec un UA de navigateur complet, il sert une page JS vide.
const BOT_UA = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";

const decode = (s: string) => s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

function metas(html: string, key: string): string[] {
    const out: string[] = [];
    const re = /<meta\s+(?:property|name)="([^"]+)"\s+content="([^"]*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) if (m[1] === key) out.push(decode(m[2]));
    return out;
}

// Liens courts de partage (spotify.link/..., spotify.app.link/...) : on suit
// la redirection jusqu'au lien open.spotify.com/track/<id>.
export async function resolveSpotifyLink(_: unknown, url: string): Promise<string | null> {
    try {
        if (!/^https?:\/\/([a-z0-9-]+\.)*(spotify\.link|spotify\.app\.link)\//i.test(url)) return null;
        const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": BOT_UA } });
        const finalUrl = res.url;
        if (/open\.spotify\.com\/(intl-[a-z-]+\/)?track\/[A-Za-z0-9]{22}/i.test(finalUrl)) return finalUrl;
        // Certains liens courts renvoient une page avec le vrai lien dedans
        const html = await res.text();
        return html.match(/https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/[A-Za-z0-9]{22}/i)?.[0] ?? null;
    } catch {
        return null;
    }
}

// Image d'une page Spotify (playlist, album, morceau, artiste...) en
// « spotify:<hash> ». Astuce : une image perso mise sur une playlist est
// hébergée par Spotify (i.scdn.co), donc devient une vraie pochette.
export async function fetchSpotifyImage(_: unknown, url: string): Promise<{ hash: string; title: string; } | { error: string; }> {
    try {
        url = url.trim();
        if (!/^https?:\/\//i.test(url)) url = "https://" + url;
        if (/(spotify\.link|spotify\.app\.link)\//i.test(url)) {
            const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": BOT_UA } });
            url = /open\.spotify\.com\//i.test(res.url) ? res.url : (await res.text()).match(/https:\/\/open\.spotify\.com\/[^"'\s<>]+/i)?.[0] ?? url;
        }
        const m = url.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album|track|artist|show|episode)\/([A-Za-z0-9]{22})/i);
        if (!m) return { error: "Lien Spotify non reconnu (playlist, album ou morceau)" };
        const res = await fetch(`https://open.spotify.com/${m[1]}/${m[2]}`, { headers: { "User-Agent": BOT_UA } });
        if (!res.ok) return { error: `Spotify a répondu ${res.status}` };
        const html = await res.text();
        const image = metas(html, "og:image")[0] ?? "";
        const title = metas(html, "og:title")[0] ?? "";
        const hash = image.match(/i\.scdn\.co\/image\/([a-f0-9]+)/i)?.[1];
        if (hash) return { hash, title };
        if (/mosaic\.scdn\.co/i.test(image))
            return { error: "Cette playlist n'a pas d'image perso (mosaïque auto) : ajoute-lui une image dans Spotify" };
        return { error: "Pas d'image Spotify sur cette page" };
    } catch (e) {
        return { error: String(e) };
    }
}

// Toutes les balises <meta> d'une page, quel que soit l'ordre des attributs
function metaMap(html: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
        const attr = (n: string) => tag.match(new RegExp(`\\b${n}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
        const key = attr("property") ?? attr("name");
        const val = attr("content");
        if (!key || !val) continue;
        const k = (key[2] ?? key[3]).toLowerCase();
        if (!out.has(k)) out.set(k, decode(val[2] ?? val[3]));
    }
    return out;
}

// N'importe quel lien d'image : un lien direct est gardé tel quel ; un lien
// de page (gyazo, ibb.co, prnt.sc, tenor, pinterest, imgur...) donne son
// image principale (og:image), comme quand Discord affiche l'aperçu d'un lien.
export async function resolveImageUrl(_: unknown, url: string): Promise<{ url: string; } | { error: string; }> {
    try {
        url = url.trim();
        if (!/^https?:\/\//i.test(url)) url = "https://" + url;
        const res = await fetch(url, {
            redirect: "follow",
            headers: { "User-Agent": BOT_UA, "Accept": "text/html,image/*;q=0.9,*/*;q=0.8" }
        });
        if (!res.ok) return { error: `le site a répondu ${res.status}` };
        const type = (res.headers.get("content-type") ?? "").toLowerCase();
        if (type.startsWith("image/")) {
            res.body?.cancel().catch(() => { });
            return { url: res.url };
        }
        if (!type.includes("html")) return { error: "ce lien n'est ni une image ni une page" };
        const html = (await res.text()).slice(0, 1_000_000);
        const meta = metaMap(html);
        const found = [
            meta.get("og:image:secure_url"), meta.get("og:image"), meta.get("og:image:url"),
            meta.get("twitter:image"), meta.get("twitter:image:src"),
            html.match(/<link\b[^>]*rel=["']image_src["'][^>]*href=["']([^"']+)["']/i)?.[1]
        ].filter((x): x is string => !!x).map(x => new URL(decode(x), res.url).href);
        if (!found.length) return { error: "aucune image trouvée sur cette page" };
        // Discord limite l'asset à 313 caractères (« mp:external/<hash>/ »
        // compris) : on prend la première image au lien assez court.
        return { url: found.find(x => x.length <= 250) ?? found[0] };
    } catch (e) {
        return { error: String(e) };
    }
}

// Image du PC → lien public. Discord n'affiche dans une activité que des
// images en ligne : on les héberge sur catbox.moe (gratuit, sans compte,
// liens permanents). Attention : l'image devient publique via son lien.
const UPLOAD_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const MAX_UPLOAD = 10 * 1024 * 1024;

export async function uploadImage(_: unknown, bytes: Uint8Array, name: string, type: string): Promise<{ url: string; } | { error: string; }> {
    try {
        if (!bytes?.byteLength) return { error: "fichier vide" };
        if (bytes.byteLength > MAX_UPLOAD) return { error: "fichier trop lourd (10 Mo max)" };
        if (!UPLOAD_TYPES.test(type)) return { error: "format non pris en charge (png, jpg, gif ou webp)" };
        const form = new FormData();
        form.append("reqtype", "fileupload");
        // Copie dans un tampon propre (les octets arrivent par l'IPC d'Electron)
        form.append("fileToUpload", new Blob([new Uint8Array(bytes)], { type }), (name || "image").replace(/[^\w.-]/g, "_"));
        const res = await fetch("https://catbox.moe/user/api.php", {
            method: "POST",
            body: form,
            headers: { "User-Agent": "FakeRPC (Vencord userplugin)" }
        });
        const text = (await res.text()).trim();
        if (!res.ok || !/^https:\/\/files\.catbox\.moe\/[\w.-]+$/.test(text))
            return { error: `l'hébergeur a répondu « ${text.slice(0, 100) || res.status} »` };
        return { url: text };
    } catch (e) {
        return { error: String(e) };
    }
}

export async function fetchSpotifyTrack(_: unknown, trackId: string): Promise<SpotifyTrackMeta | { error: string; }> {
    if (!/^[A-Za-z0-9]{22}$/.test(trackId)) return { error: "ID de morceau invalide" };
    try {
        const res = await fetch(`https://open.spotify.com/track/${trackId}`, {
            headers: {
                "User-Agent": BOT_UA,
                "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8"
            }
        });
        if (!res.ok) return { error: `Spotify a répondu ${res.status}` };
        const html = await res.text();

        const title = metas(html, "og:title")[0] ?? "";
        const desc = (metas(html, "og:description")[0] ?? "").split(" · ");
        const artistIds = metas(html, "music:musician").map(u => u.split("/artist/")[1]?.split(/[?/]/)[0] ?? "").filter(Boolean);
        const artistNames = (metas(html, "music:musician_description")[0] ?? desc[0] ?? "").split(", ");
        const albumId = metas(html, "music:album")[0]?.split("/album/")[1]?.split(/[?/]/)[0] ?? "";
        const image = metas(html, "og:image")[0] ?? "";
        const duration = parseFloat(metas(html, "music:duration")[0] ?? "0") || 0;

        if (!title) return { error: "Morceau introuvable" };

        // Discord sépare les artistes par "; ". Si un nom contient une
        // virgule, le découpage ne colle plus aux ID : on garde le texte brut.
        const artists = artistNames.length === artistIds.length ? artistNames.join("; ") : artistNames.join(", ");
        return {
            trackId,
            title,
            artists,
            artistIds: artistIds.slice(0, 5),
            albumName: desc.length >= 3 ? desc[1] : "",
            albumId,
            imageHash: image.match(/\/image\/([a-f0-9]+)/i)?.[1] ?? "",
            durationMs: Math.round(duration * 1000)
        };
    } catch (e) {
        return { error: String(e) };
    }
}
