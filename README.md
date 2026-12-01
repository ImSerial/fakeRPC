# FakeRPC

Userplugin Vencord / Equicord : une Rich Presence factice, multi-profils, qui ressemble à une vraie.

## Profils

| Profil | Ce que voient les autres |
| --- | --- |
| Twitch | « En direct sur Twitch » |
| Regarde | « Regarde Twitch », avec barre de progression |
| Spotify | « Écoute Spotify », identique à une vraie écoute (Écouter ensemble, Écouter sur Spotify, titre/artiste/album cliquables) |
| PlayStation | « Joue sur PS5 » ou « En direct » |
| Xbox | « Joue sur Xbox » ou « En direct » |
| Personnalisé | « Joue » |

Tous les profils peuvent être actifs en même temps. Ils reviennent tout seuls au redémarrage.

## Fonctions

- Aperçu en direct de la carte telle que les autres la voient (chrono, compte à rebours, barre, boutons).
- Spotify : un vrai lien de morceau est obligatoire. Titre, artistes, album, pochette et durée sont lus sur open.spotify.com. Pas de boutons, comme le vrai.
- Sauvegardes par profil : plusieurs versions (jeux, morceaux, streams), chargées en un clic.
- Jusqu'à 2 boutons par carte (sauf Spotify).
- Images de n'importe quel site : lien direct, ou lien de page (Tenor, Giphy, Gyazo...), l'image principale est retrouvée toute seule. Ou pochette Spotify.
- Import d'images depuis ton PC (png, jpg, gif, webp, 10 Mo max) : elles sont mises en ligne sur catbox.moe, avec un lien public et permanent, car Discord n'affiche que des images en ligne.
- L'aperçu se met à jour pendant que tu tapes.
- Diagnostic : suit chaque carte de ton Discord jusqu'au serveur.

## Installation

1. Copie le dossier `fakeRPC` (avec `index.tsx`, `native.ts` et `styles.css`) dans `src/userplugins/` de ton clone Vencord ou Equicord.
2. Lance `pnpm build`, puis redémarre Discord.
3. Active FakeRPC dans les réglages des plugins.

`native.ts` est nécessaire pour lire les liens Spotify (il n'y a pas de partie native sur la version web).

## Bon à savoir

- Discord n'envoie qu'une seule activité « Joue » à la fois. En direct, Regarde et Écoute se cumulent.
- Barre « écoulé / total » : seulement sur Regarde et Spotify. Sur En direct et Joue, une durée affiche le temps restant.
- Les boutons sont visibles par tous, mais cliquables chez les autres seulement avec un App ID (gratuit sur discord.com/developers), différent pour chaque profil.
- Si tu écoutes vraiment Spotify en même temps, Discord ne garde qu'une des deux cartes.
