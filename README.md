# Prixcarburant

Application web (PWA) qui affiche le prix du **SP95** dans les stations autour de votre position, du moins cher au plus cher.
Toutes les stations du rayon sont listées. Sans SP95 (non vendu ou en rupture), c'est le prix du **SP98** qui est affiché
(étiquette « SP98 », classé avec les autres prix, historique du SP98). Les stations sans le carburant choisi ni son
repli viennent ensuite, par distance, avec leurs autres prix (beaucoup ne vendent que du SP95-E10).
Autres carburants disponibles dans le sélecteur : SP95-E10, SP98, Gazole, E85, GPL.

- Rayon réglable (2 à 30 km), tri par distance (par défaut) ou par prix, vue liste ou carte (Leaflet + OpenStreetMap).
- Couleur du prix : vert = tiers le moins cher, orange = moyen, rouge = le plus cher (calculé sur les stations affichées).
- Prix non mis à jour depuis plus de 3 jours grisés (« prix ancien »).
- Enseigne et logo de chaque station (liste et carte).
- Lien d'itinéraire Google Maps.
- Clic sur une station de la liste : historique du prix sur 7 jours (courbe, tendance, min/max), avec le cours du
  **Brent** ($/baril) en pointillés sur un axe secondaire à droite.
- Préférences (carburant, rayon, tri) mémorisées dans le navigateur (`localStorage`, clé `prixcarburant.v1`).

## Données

Flux instantané officiel [prix-carburants.gouv.fr](https://www.prix-carburants.gouv.fr/), via l'API Opendatasoft de
data.economie.gouv.fr (jeu `prix-des-carburants-en-france-flux-instantane-v2`) : sans clé, CORS ouvert, appelée
directement depuis le navigateur (filtre `within_distance(geom, …)`, pagination par 100, 1000 stations maximum).

Historique : fichiers quotidiens officiels `https://donnees.roulez-eco.fr/opendata/jour/AAAAMMJJ` (zip ~1 Mo,
CORS ouvert, dernier prix connu de chaque station en fin de journée). J-6 à J-1 sont téléchargés au premier clic,
décompressés dans le navigateur (`DecompressionStream`) et gardés dans le Cache Storage (`prixcarburant-jours`) ;
le point du jour est le prix du flux instantané.

Enseignes : le jeu officiel ne les contient pas. Elles viennent de l'API communautaire
[prix-carburants.2aaz.fr](https://swagger.2aaz.fr/) (mêmes identifiants de station, CORS ouvert, sans clé) :
`/station/{id}` pour quelques stations, sinon `/stations/around/{lat},{lon}` par pages de 20 (en-tête `Range`).
Résultat mis en cache 30 jours par station (`localStorage`, clé `prixcarburant.brands.v1`) ; si l'API ne répond pas,
l'appli fonctionne sans enseignes. Logo : icône du site de l'enseigne (`google.com/s2/favicons`, table `BRAND_LOGOS`
dans `app.js`), à défaut une pastille avec les initiales.

Brent : cours de clôture quotidien du contrat à terme BZ=F (Yahoo Finance). La source n'autorise pas les appels depuis
un navigateur (pas de CORS) : la fonction Netlify `netlify/functions/brent.mjs` sert de relais
(`/.netlify/functions/brent`, cache CDN 1 h). Le week-end, la clôture du vendredi est reprise. Sans la fonction
(hébergement statique, `python -m http.server`, source en panne), le graphique s'affiche sans le Brent.

OpenStreetMap (Overpass) a été écarté : trop lent depuis le navigateur (30 à 40 s) et souvent indisponible.

## Fichiers

- `index.html`, `style.css`, `app.js` : l'application, sans build.
- `sw.js`, `manifest.webmanifest`, `icon.svg` : installation sur l'écran d'accueil et ouverture hors ligne de l'interface.
- `netlify/functions/brent.mjs` : relais du cours du Brent (sans dépendance).
- `dev-server.mjs` : serveur de développement local (fichiers + fonctions).

## Lancer en local

```bash
node dev-server.mjs
```

Puis http://localhost:8124 (la géolocalisation exige `localhost` ou HTTPS). `dev-server.mjs` (Node, sans dépendance)
sert les fichiers sans cache et exécute les fonctions de `netlify/functions/` comme Netlify, Brent compris.
Un simple `python -m http.server 8124` marche aussi, mais sans le Brent.

## Déploiement

Netlify (*Import from Git*, aucune commande de build ; `netlify.toml` déclare le dossier publié `.` et les fonctions),
nécessaire pour le Brent. Ailleurs (GitHub Pages, Azure Static Web Apps), tout fonctionne sauf le Brent.
HTTPS obligatoire pour la géolocalisation.
