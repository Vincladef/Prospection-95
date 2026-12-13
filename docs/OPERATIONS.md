# Guide d'exploitation — Prospection 95

## État opérationnel

Le système conserve trois commandes indépendantes : la variable serveur `OUTBOUND_ENABLED`, l'autorisation persistante `app.settings.outbound_enabled` et la pause générale `app.settings.emergency_stop`. Le propriétaire a autorisé l'exploitation le 23 octobre 2026 : les deux premières sont actives et la pause générale est levée.

Un déploiement, un import ou une migration ne modifie jamais ces valeurs. Le bouton de pause reste disponible pour une décision manuelle ; les protections par quota, calendrier, exclusion, idempotence et incident sérieux continuent de s'appliquer.

## Cadence d'envoi

Le statut de campagne « Sans nouveaux prospects » (`existing_only`) conserve
la rédaction IA, les variantes, la validation et les envois des prospects déjà
rattachés. La recherche et `agent_api.register_prospect` restent réservés aux
campagnes `active`. Les candidats déjà rattachés peuvent encore être réservés.
Les objectifs, quotas, horaires et itérations ne sont pas réinitialisés lors du
changement de statut ; « Pas actif » et « Archivée » conservent leur comportement.
Les migrations 030 puis 031 doivent être appliquées dans deux transactions
distinctes : PostgreSQL exige que la nouvelle valeur d'enum soit validée avant
son utilisation. La recette `db/tests/031_existing_only_campaign.sql` s'exécute
uniquement sur une branche isolée et annule toutes ses données de test.

Les réponses Gmail sont synchronisées chaque minute, en alternant les flux par
compte. Un curseur `__LIVE_ALL__` indépendant lit les messages récents de
« Tous les messages » depuis le premier envoi confirmé du compte ; le rattrapage
historique INBOX et la réconciliation Envoyés conservent leurs propres curseurs.
Les copies sortantes sont ignorées par le flux entrant, les doublons restent
filtrés par les identifiants des messages. Une réponse normale liée à la
conversation déclenche l'arrêt existant des relances et le statut « Répondu »
prime alors sur celui du prochain email. Les réponses automatiques et les
absences restent distinctes des réponses normales.

Dans le CRM, la cellule de statut affiche aussi la dernière étape envoyée
(par exemple « J0 envoyé », puis « R1 · Validé »). Le menu agit toujours sur les
messages restant à envoyer, sans modifier les étapes déjà expédiées. Le filtre
« Expédiés / réponses » et le compteur d'envois incluent les séquences dont une
étape est partie, même si les relances restent validées ou programmées.

Le worker `dispatch-outbox` est appelé chaque minute. Chaque appel tire une
opportunité d'envoi avec une probabilité de 1/5, puis attend entre 0 et 3 secondes
avant d'interroger la file. Avec une file disponible, l'intervalle moyen reste
proche de cinq minutes, mais les intervalles varient : des envois rapprochés ou
des pauses plus longues sont possibles. Cette moyenne n'est ni un quota ni un
délai maximal garanti. Les dates prévues restent des dates au plus tôt.

Les appels sans opportunité quittent immédiatement, sans accès à la base. Aucun
bail n'est détenu pendant l'attente. Les dates réparties dans les plages des
comptes sont conservées ; la réservation existante vérifie ensuite les horaires,
quotas journaliers et de chauffe, pauses, exclusions et validations, en donnant
la priorité aux J0 éligibles avant les relances dues. Les protections contre les doublons et le rejeu
d'un résultat SMTP incertain restent inchangées. Aucune migration n'est requise.

## Édition des campagnes et variantes A/B

A1 est la référence du premier test ; B1, C1, etc. en sont les variantes.
Le deuxième test possède sa propre référence A2. L’éditeur ouvre directement
la référence et n’expose aucun niveau de configuration supplémentaire.

Les blocs identiques à A sont hérités. « Personnaliser » crée une différence
propre à la variante ; « Reprendre A1 » reprend le bloc de la référence du test.
Une modification de A met à jour les blocs hérités des variantes préparées,
sans toucher leurs blocs personnalisés ni les autres tests. Une consigne
explicitement vide reste vide. Les différences historiques sont conservées
comme personnalisations : ouvrir l’éditeur ne réécrit aucune donnée.

Le stockage existant conserve un instantané effectif des variantes, compatible
avec les fonctions SQL de rédaction et de réponse. La création de B copie les
valeurs effectives de A, puis applique ses différences. La requête verrouille
et vérifie les versions de la référence et de la campagne pour détecter un
changement concurrent. Un nouveau test copie sa référence, indépendante du
précédent. Aucune migration ni réécriture de production n’est nécessaire.

Les variantes d’un test préparé sans affectation restent modifiables. Dès
qu’une variante est affectée, sa référence est protégée ; un test démarré reste
en consultation. Les sauvegardes utilisent les numéros de version chargés.
En cas d’échec partiel, seules les modifications encore non confirmées sont
réessayées. Les actualisations anciennes n’écrasent pas les sauvegardes.
Les emails personnalisés et les cycles déjà commencés gardent leur contenu.

Les délais visibles dans Campagnes, Messages et le détail d’une séquence sont
relatifs à l’envoi SMTP confirmé précédent : R1 +3 jours après J0, R2 +7 après
R1, R3 +7 après R2, R4 +14 après R3 et R5 +14 après R4. Les horaires et quotas
peuvent reporter l’envoi. Le calcul backend `app.prospection_earliest_at` reste
inchangé.

## Environnements distants

- dépôt : `Vincladef/Prospection-95`, production sur `main` ;
- site Netlify : `prospection-95`, URL `https://prospection-95.netlify.app` ;
- projet Neon : `snowy-math-99695975`, base `prospection95` ;
- branche Neon principale : `br-bitter-hill-baxuhpw7`.

Une branche Neon temporaire doit toujours précéder une migration de la branche principale. Ne pas utiliser `DATABASE_URL` du runtime pour appliquer le schéma.

## Variables Netlify minimales

| Variable | Portée attendue | Sensibilité | État lors de la préparation |
| --- | --- | --- | --- |
| `VITE_NEON_AUTH_URL` | Builds | publique | configurée |
| `DATABASE_URL` | Functions | secrète | configurée avec `prospection95_runtime`, rôle applicatif restreint |
| `BOBWORK_API` | Functions | secrète | clé BobWork, jamais transmise au navigateur |
| `NEON_AUTH_JWKS_URL` | Functions | publique | configurée |
| `ADMIN_EMAIL` | Functions | non secrète | configurée |
| `APP_BASE_URL` | Functions | publique | configurée |
| `APP_TIMEZONE` | Functions | publique | configurée à `Europe/Paris` |
| `OUTBOUND_ENABLED` | Functions | non secrète | configurée à `true` en production |

`NEON_API_KEY` et `NETLIFY_AUTH_TOKEN` sont des jetons d'administration et ne sont pas requis par l'application. Ils doivent être absents de la configuration du site. Ne jamais les renommer pour les faire consommer par l'application.

### Clé du coffre

La clé AES de 32 octets est créée automatiquement après la première connexion de l’administrateur et conservée dans le store privé Netlify Blobs `prospection95-vault-keys`, région `eu-central-1`. La création est atomique (`onlyIfNew`) et les lectures utilisent la cohérence forte. La clé n’est envoyée ni au navigateur ni à Neon ; les Blobs ne sont accessibles qu’au code serveur du site.

`CREDENTIALS_ENCRYPTION_KEY` peut remplacer ce mécanisme en développement local. Une rotation utilise une nouvelle version (`CREDENTIALS_KEY_VERSION`) et doit réenregistrer les identifiants avant le retrait de l’ancienne clé. Ne jamais supprimer le store ou une version encore référencée par `vault.credentials.key_version` : les identifiants deviendraient irrécupérables.

## Migrations Neon

Les dix-neuf migrations sont additives et s'appliquent dans l'ordre lexical. Procédure :

1. créer une branche enfant de la branche principale ;
2. appliquer `db/migrations/001_...` à `019_...` avec le propriétaire de cette branche ;
3. exécuter toutes les assertions de `db/verify.sql` ;
4. inspecter le diff de schéma ;
5. obtenir l'accord explicite du propriétaire ;
6. prendre un snapshot/point de restauration ;
7. appliquer exactement les mêmes fichiers à la branche principale ;
8. relancer `db/verify.sql` avant de remplacer `DATABASE_URL`.

Pour un retour de sécurité sans destruction :

```sql
\i db/rollback/disable-application.sql
```

Ce script coupe l'envoi et diffère le travail actif. Un retour de schéma doit utiliser une restauration Neon contrôlée ; ne jamais supprimer des tables en urgence.

## Rôles SQL du runtime et des agents

Les migrations créent deux rôles de groupe `NOLOGIN` : `prospection95_app` et `prospection95_agent`. La migration 019 donne aussi le contrat agent au login `prospection95_runtime` déjà utilisé en production ; elle ne crée donc aucun mot de passe supplémentaire.

Créer avec Neon un rôle LOGIN distinct pour le backend, puis :

```sql
GRANT prospection95_app TO prospection95_runtime;
```

Générer son URL poolée TLS et l'enregistrer dans `DATABASE_URL`. Vérifier :

```sql
SELECT pg_has_role(current_user, 'prospection95_app', 'member');
SELECT NOT has_schema_privilege(current_user, 'agent_api', 'CREATE');
```

Les planifications peuvent se connecter avec le même login `prospection95_runtime`. Il hérite de `prospection95_agent`, mais les écritures commerciales restent limitées aux fonctions contrôlées de `agent_api` ; la proposition directe qui contournerait les itérations est révoquée.

Pour une installation qui exige une séparation physique des identifiants, il reste possible de créer un autre rôle LOGIN :

```sql
GRANT prospection95_agent TO prospection95_chatgpt;
```

Il ne doit recevoir aucun autre rôle. Vérifier avec les assertions de `db/verify.sql`, notamment l'absence totale d'accès à `vault.credentials`, `app.outbox_jobs` et `app.confirm_smtp_acceptance`.

## Import du CRM et de la V53

Dans **Paramètres → Prospects** :

1. sélectionner le CSV/JSON ou analyser les clés `localStorage` du navigateur V53 ;
2. examiner les volumes, emails valides, contacts non adressables, exclusions, historiques et doublons ;
3. confirmer uniquement après sauvegarde ;
4. contrôler les lignes rejetées et les campagnes créées.

Toutes les campagnes importées restent `inactive` avec `imported_disabled=true`. L'import ne crée aucun travail SMTP. Les vingt colonnes du CSV restent dans `app.import_rows`; une date française est interprétée en `Europe/Paris`. Un lien ou texte non-email reste dans `contact_raw` et n'est jamais destinataire SMTP.

Le CRM transmis a été uniquement prévisualisé localement pendant le développement : aucune donnée réelle n'a été ajoutée au dépôt ni à Neon.

## Ajouter les comptes Gmail

Prérequis : HTTPS et utilisateur Neon Auth correspondant à `ADMIN_EMAIL`. Le coffre est initialisé automatiquement à la première connexion.

1. Activer la validation en deux étapes du compte Google.
2. Créer un mot de passe d'application dédié.
3. Dans **Paramètres → Comptes Gmail**, choisir le rôle : expéditeur, Gmail principal ou boîte de test.
4. Saisir adresse, identité, mot de passe, limite et calendrier.
5. Lancer le test SMTP / IMAP et vérifier l'affichage vert des deux connexions. Le test d'envoi manuel reste un diagnostic distinct, vers l'adresse saisie.
6. Vérifier la date IMAP et les éventuels codes d'erreur.

Dans le Gmail principal, configurer manuellement :

- les transferts des comptes expéditeurs vers le compte principal ;
- les identités **Envoyer des e-mails en tant que** ;
- l'autorisation et l'adresse de réponse correctes pour chaque alias.

Le worker lit `INBOX` et le dossier spécial IMAP `\Sent` de façon incrémentale. Un message envoyé manuellement n'est conservé que s'il correspond à une conversation existante. Si aucun compte de rôle « Gmail principal » n'est configuré, les brouillons de réponse sont créés dans le compte expéditeur de la conversation.

### Recette réelle brouillon/alias

Cette recette ne peut pas être remplacée par un test unitaire :

1. utiliser deux adresses de test explicitement autorisées ;
2. envoyer J0 vers le destinataire de test ;
3. répondre, laisser le transfert arriver au Gmail principal ;
4. vérifier dans Neon la réponse et l'arrêt des relances ;
5. faire proposer un brouillon via `agent_api.propose_reply_draft` ;
6. confirmer que le brouillon apparaît dans le Gmail principal, dans le bon fil, avec le bon alias `From` ;
7. le modifier et l'envoyer manuellement ;
8. confirmer la détection dans `\Sent` et l'absence de second brouillon/relance.

Le backend IMAP positionne les en-têtes RFC mais ne peut pas garantir à lui seul le fil ou l'alias sélectionné par l'interface Gmail. Si ce test échoue, conserver la demande en attente et prévoir un consentement OAuth Gmail API explicite ; un mot de passe d'application ne donne pas accès à l'API REST Gmail.

## BobWork et vérificateurs

La clé BobWork est la variable Netlify secrète `BOBWORK_API`, limitée aux Functions. Aucun champ BobWork n’est affiché dans **Tests & réception** et la clé n’est jamais envoyée au navigateur ni stockée dans Neon.

L’adaptateur utilise uniquement le contrat officiel disponible en lecture : `GET /mailboxes`, `GET /stats` et `GET /domains`, avec authentification Bearer. Les boîtes sont rapprochées des comptes Gmail ; les statistiques et domaines assainis sont exposés aux agents par `agent_api.bobwork_latest_resources`. Le worker `sync-bobwork` s’exécute toutes les six heures ; **Comptes Gmail → Détails de délivrabilité → Actualiser les mesures BobWork** déclenche la même lecture immédiatement.

Le champ BobWork `ready_for_outbound` reste une observation du préchauffage. Une valeur `false` ne suspend pas le compte Prospection 95 et ne remplace pas les garde-fous effectifs : statut du compte, pause explicite, vérifications SMTP/IMAP, incidents, quotas et horaires. L’agent commercial ne doit donc pas en faire un blocage autonome.

Après configuration ou rotation de la variable :

1. publier un nouveau déploiement Netlify, les variables étant figées par déploiement ;
2. déclencher **Actualiser les mesures BobWork** ;
3. vérifier une réponse réelle et la date `observed_at` ;
4. comparer les boîtes renvoyées aux comptes Gmail ;
5. conserver `unknown` pour toute propriété absente.

L’intégration ne modifie jamais BobWork et ne change aucun paramètre de préchauffage automatiquement. TinyFish reste dans la planification ChatGPT, jamais dans Netlify.

## Suivi signé des ouvertures et des clics

Les options se règlent campagne par campagne et ne modifient que les futurs envois. Le backend transforme les liens HTTP(S) en redirections signées et ajoute, si demandé, un pixel d'ouverture. La clé HMAC est créée atomiquement dans le store privé Netlify Blobs `prospection95-tracking-keys`, région `eu-central-1`, puis lue en cohérence forte. `TRACKING_SIGNING_KEY`, limitée aux Functions, permet uniquement un remplacement contrôlé.

Les endpoints publics `/t/c/:token` et `/t/o/:token` n'acceptent que des jetons signés et expirables. La base conserve l'empreinte SHA-256 du jeton, le domaine du lien et une classe d'agent ; elle ne conserve ni adresse IP ni agent utilisateur brut. Une ouverture reste une observation technique potentiellement déclenchée par un proxy d'images comme Gmail. Ne jamais la présenter comme une lecture humaine certaine.

Le backend utilise par défaut `https://95.denizdong.fr` pour les futurs liens
de clic (`/t/c/`) et pixels (`/t/o/`, ou `/t/r/` pour la durée de lecture).
Cette valeur publique est versionnée dans `tracking.mts` et ne dépend pas du
domaine principal Netlify (`URL` ou `DEPLOY_PRIME_URL`). Aucune nouvelle variable
Netlify n’est nécessaire. Un remplacement facultatif `TRACKING_BASE_URL`, limité
aux Functions, doit être une origine HTTPS sans chemin, identifiants, paramètres
ni fragment. Le domaine est un alias
du même site Netlify : aucune nouvelle fonction, base ou clé de signature.
`APP_BASE_URL` reste `https://prospection-95.netlify.app` pour l’interface.
La préparation des liens intervient au moment de l’envoi : seuls les nouveaux
liens changent, y compris pour les messages déjà en attente d’envoi. Les emails
déjà envoyés ne sont pas réécrits. Conserver le site `prospection-95.netlify.app`,
les routes historiques et la clé HMAC afin de servir leurs anciens liens.

Recette réelle minimale :

1. utiliser une campagne et un destinataire de recette explicitement identifiés ;
2. conserver les autres campagnes inactives pendant la recette ;
3. activer le suivi sur la campagne avant la génération de l'email ;
4. vérifier que le clic redirige vers la destination et apparaît comme « Clic observé » ;
5. vérifier l'ouverture sur un client qui charge les images, en conservant la qualification « signal technique ».

## Arrêt, reprise et activation SMTP

### Arrêt immédiat

Utiliser le bouton d'arrêt d'urgence. Si l'interface est indisponible, exécuter `db/rollback/disable-application.sql`, puis remettre `OUTBOUND_ENABLED=false`.

### Reprise après une pause explicite

Avant de désactiver l'arrêt d'urgence :

- résoudre les travaux `uncertain` et les incidents sérieux ;
- vérifier les exclusions et l'historique global ;
- vérifier chaque compte, quota, horaire et état BobWork réellement disponible ;
- contrôler les campagnes actives et l'approbation des messages ;
- effectuer la recette de réponse juste avant relance ;
- saisir une raison de reprise dans l'interface.

### Activation commerciale d'une nouvelle installation

L'activation nécessite une autorisation explicite du propriétaire. Cette autorisation a déjà été donnée pour la production actuelle. Pour une nouvelle installation, ordre conseillé :

1. compte et destinataire de test uniquement ;
2. `OUTBOUND_ENABLED=true` ;
3. arrêt d'urgence encore actif ;
4. activer `app.settings.outbound_enabled` ;
5. désactiver l'arrêt d'urgence avec une raison ;
6. vérifier un unique message de test et sa réconciliation ;
7. réactiver seulement les campagnes voulues.

## Sauvegarde et restauration

L'export JSON depuis **Paramètres → Prospects** sert à l'inspection et à la conservation métier. Il ne remplace pas une sauvegarde de base complète.

Avant migration, import important ou activation : créer un snapshot/une branche Neon. Pour restaurer :

1. activer l'arrêt d'urgence et couper `OUTBOUND_ENABLED` ;
2. restaurer le snapshot dans une branche séparée ;
3. exécuter `db/verify.sql` et comparer les volumes ;
4. basculer seulement après validation ;
5. conserver l'ancienne branche jusqu'à la fin de la recette.

Ne pas réimporter aveuglément l'export JSON dans le formulaire CSV : les formats n'ont pas le même rôle.

## Build, déploiement et retour arrière

Avant commit :

```bash
npm ci
npm run check
npx netlify-cli@latest build --offline
git diff --check
```

Le push sur `main` déclenche la production Netlify. Ne pousser qu'après migration principale réussie et configuration sûre des variables. Après déploiement : vérifier `/api/health`, la connexion, le tableau de bord et les fonctions planifiées. Ne pas modifier l'autorisation SMTP existante.

Retour arrière applicatif : republier le dernier déploiement Netlify sain ou revert du commit, puis laisser les verrous d'envoi actifs. Les migrations sont additives ; restaurer Neon séparément seulement si la compatibilité l'exige.

## Limites à ne pas masquer

- Aucun brouillon/alias, BobWork ou parcours TinyFish réel ne doit être considéré comme validé sans recette avec les identifiants utilisateur.
- Le coffre dépend du store privé Netlify Blobs ; ne jamais supprimer `prospection95-vault-keys` tant que des identifiants existent dans Neon.
- Le suivi d'ouverture/clic est instrumenté et signé, mais une recette réelle sur un futur email de campagne reste nécessaire ; les ouvertures peuvent être bruitées par les proxys et scanners.
- Les métriques A/B reposent sur les événements présents ; aucune conclusion statistique automatique n'est fabriquée.
- Le build et une branche Neon de validation ne prouvent pas le fonctionnement des services externes.

## Checklist de recette finale

- [ ] dix-neuf migrations et toutes les assertions `db/verify.sql` sur la branche principale ;
- [ ] `DATABASE_URL` du rôle runtime restreint ;
- [ ] aucun jeton d'administration dans le runtime Netlify ;
- [ ] coffre Netlify Blobs initialisé et ajout Gmail disponible ;
- [ ] compte Neon Auth administrateur et refus d'un autre compte ;
- [ ] import contrôlé sans travail SMTP ;
- [ ] Gmail principal + expéditeur de test, IMAP réel ;
- [ ] J0 de test, réponse, arrêt des relances, brouillon, alias/fil, envoi manuel et réconciliation `\Sent` ;
- [ ] diagnostic de test idempotent et rapport sourcé ;
- [ ] BobWork réel ou état explicitement inconnu ;
- [ ] concurrence, quota, résultat SMTP incertain et arrêt d'urgence ;
- [ ] autorisation serveur, autorisation Neon et pause générale cohérentes avec la décision actuelle du propriétaire.

## Sélection des statuts dans Messages

Cliquer puis glisser dans la colonne Statut sélectionne une plage des lignes visibles. Maj + clic et Maj + flèches étendent la sélection. Le menu « Statut de la sélection » applique un statut à la plage ; les lignes exclues, en préparation ou verrouillées restent protégées. La poignée bleue recopie le statut de la première cellule de la plage, vers le haut ou le bas, uniquement au relâchement. Échap annule le glissement.

Quand le tableau a le focus : Ctrl/⌘ + A sélectionne les statuts visibles, C/V copie et colle une colonne de statuts, D recopie le premier statut vers le bas, Z annule et Maj + Z (ou Ctrl + Y) rétablit. L'historique garde les 20 dernières opérations de cette session. Les versions renvoyées par le serveur sont vérifiées lors des annulations ; un envoi engagé ou une modification concurrente peut empêcher certaines lignes de revenir en arrière. Une opération accepte au plus 500 lignes. Un changement de filtre ou de tri efface la sélection. Aucun texte d'email n'est modifié par ces commandes.

## Réponses IA par échange

Chaque campagne possède `reply_mode` (`draft` par défaut, `automatic` sur choix
explicite) et `reply_iteration_instructions` (une consigne vide par défaut,
1 à 100 passes). La section Gestion des réponses suit Instructions pour les
réponses. Les consignes existantes, y compris les surcharges de variante, et les
consignes générales restent utilisées.

Le flux horaire ChatGPT classe les messages puis traite une passe par source
via `claim_reply_iteration` et `complete_reply_iteration`. Neon conserve chaque
passe et le texte final. Les cycles sont identifiés par l'email entrant, pas par
le prospect : une nouvelle réponse ouvre un nouveau cycle. Les sources dépassées,
refus/oppositions et réponses déjà effectuées manuellement ne sont pas éligibles.
Les cycles commencés conservent leur mode et leurs passes ; passer le mode en
brouillon retire les réponses automatiques encore en file et conserve leur texte.

En mode brouillon, `sync-drafts` matérialise la demande dans Gmail. En automatique,
la dernière passe crée un email `kind=reply` et un job `job_kind=reply`, jamais un
brouillon. Le délai est tiré une fois entre 10 et 30 minutes après cette dernière
passe ; `next_account_send_at` applique ensuite la plage du compte. La réservation
et le démarrage SMTP revérifient l'éligibilité et partagent les quotas existants.
La confirmation d'une réponse ne modifie pas l'étape J0–R5 et ne reprend pas les
relances. Les erreurs ambiguës gardent la protection `uncertain` sans rejeu.

Le CRM affiche le progrès du dernier échange et les dernières versions IA ; le
panneau de séquence montre les 50 derniers messages reçus/envoyés et la réponse
en préparation. L'historique intégral reste dans Neon. Les versions IA intermédiaires
sont consultables via `agent_api.reply_iteration_history`.

Recette : `db/tests/034_reply_workflow.sql` sur branche isolée. Les confirmations
SMTP y sont simulées uniquement dans des fixtures annulées ; aucun email externe
n'est envoyé. La mise en production ne change aucun mode de campagne existant.

Le flux `__LIVE_SENT__` rattrape les envois récents indépendamment des anciens
Envoyés. `__LIVE_ALL__` réconcilie également nos copies sortantes au lieu de les
ignorer. Les relances et réponses automatiques sont maintenant contrôlées par une relecture ciblée Gmail après réservation et avant SMTP (migration 039). Ce contrôle remplace l'ancienne condition de fraîcheur globale de `__LIVE_SENT__` : un rattrapage historique lent ne bloque plus une conversation correctement vérifiée. Une lecture incomplète ou en échec diffère le job sans tentative SMTP.

## Portée automatique et instructions de réponse unifiées

`reply_auto_scope` vaut `first` pour les nouvelles campagnes et pour les
campagnes jusque-là en brouillon. Les campagnes déjà automatiques conservent
`all` lors de la migration. Avec `first`, seule la réponse au premier message
humain de la conversation peut partir automatiquement ; les suivantes restent
en brouillon. Les refus et exclusions restent bloquants. Restreindre la portée
convertit en brouillons les réponses ultérieures encore en file, sans toucher
aux messages envoyés ni à ceux dont le transport a déjà commencé.

La section unique Instructions de réponse propose une ou plusieurs étapes et
les pièces jointes communes à ces étapes. Les variantes A/B conservent leurs
surcharges. La migration 036 regroupe les consignes générales et la première
étape sans changer le nombre d'étapes ; les workflows déjà commencés conservent
leurs instructions, leur texte, leur compteur et une copie de leur contexte.
Les anciens clients qui écrivent `replyInstructions` sont normalisés vers la
première étape. Les fichiers binaires sans extraction restent disponibles comme
pièces jointes, sans contenu textuel inventé pour l'IA.

Le suivi des ouvertures et clics était déjà activé par défaut dans l'interface ;
la création CRM est alignée sur ce défaut. Un choix explicite de désactivation
reste respecté et aucune campagne existante ne voit son suivi modifié.

## Confirmation de configuration BobWork

L'assistant Gmail propose Connexion, Limites, Warm-up BobWork puis Vérification.
Le lien ouvre `https://emailwarmup.bobwork.ai/app` dans un nouvel onglet. La case
« J’ai connecté cette boîte mail à BobWork » est conservée dans
`bobwork_setup_confirmed` et reste modifiable. Elle est facultative et ne change
ni les quotas ni les autorisations d'envoi ; les mesures et l'état technique
BobWork restent issus de la synchronisation réelle, indépendamment de cette case.

## Délivrabilité et budget IA

L'indice est une estimation ChatGPT documentée, basée sur les observations Neon
(BobWork, tests externes et SMTP), pas une moyenne ni un score BobWork supposé.
Sans évaluation, le CRM affiche Non évalué ; les mesures brutes restent visibles.
Si une décision récente ne chiffre pas l’indice, la dernière note numérique
disponible reste affichée avec sa date et la mention explicite « historique ».
Elle n’est ni recalculée ni présentée comme l’évaluation actuelle. Sans ancienne
note, une décision sans score apparaît « Non chiffré » ; le taux BobWork courant
reste affiché séparément. Les plafonds utilisent toujours la décision actuelle.

Les détails du compte proposent un graphique interactif des snapshots BobWork :
taux de spam déclaré, envois et erreurs sur sept jours glissants. Les périodes
7 jours, 30 jours et historique sont disponibles (180 jours, 1 000 observations
maximum par compte). Les observations de même date sont dédupliquées ; seules
les métriques numériques autorisées sont transmises au navigateur, sans payload
BobWork brut. Les absences restent inconnues, interrompent la courbe et ne sont
jamais remplacées par zéro. Une mesure isolée n’est pas présentée comme une
tendance. La navigation par curseur ou survol donne la date et la valeur exacte.
Les dix dernières décisions et leurs raisons sont affichées sur chaque compte ;
l'historique complet est immuable dans `app.deliverability_decisions`.

Le budget IA est indépendant des plafonds utilisateur. Sans décision, les anciens
plafonds continuent de s'appliquer. Les décisions sont sérialisées par compte,
idempotentes et protégées par le dernier identifiant attendu. Les références
aux preuves sont contrôlées et les derniers BobWork et rapport externe disponibles
sont obligatoires dans le contexte fourni. Aucun seuil de décision n'est imposé.
Le moteur applique les plafonds à la réservation et recontrôle le volume avant
SMTP, sans lever les pauses manuelles ou globales. Une hausse peut reprendre
une suspension budgétaire IA ; elle ne modifie pas les plafonds du propriétaire.
La planification existante conserve sa fréquence et réévalue chaque compte.


## Fiabilisation des échanges (039)

`mailbox-sync.mts` porte l'ingestion commune au worker de synchronisation et au
contrôle avant envoi. La correspondance utilise les identifiants RFC des messages
entrants et sortants, l'identifiant de fil Gmail et celui des brouillons de
l'application, puis l'adresse du correspondant lorsque le message est postérieur
à la création de la conversation. Les brouillons IMAP ne sont jamais classés comme
des envois. Les curseurs avancent uniquement après enregistrement complet du lot ;
une reprise déduplique les messages déjà stockés. Un message initialement sans
conversation peut être rattaché sur relecture et déclenche alors l'arrêt des
relances. Les comptes mis en pause restent synchronisés.

Pour R1–R5 et les réponses automatiques, le backend lit les messages concernés
sans utiliser le curseur général, puis enregistre une preuve liée au bail.
Gmail indisponible ou contrôle incomplet : report de deux minutes, sans consommer
une tentative SMTP. Le dernier contrôle SQL vérifie aussi l'arrêt des relances,
la campagne, les exclusions, le compte et les budgets existants. Il reste une
courte fenêtre entre la dernière lecture Gmail et l'envoi SMTP : une réception
survenant pendant SMTP ne peut pas rappeler un email déjà accepté.

`sync-drafts` utilise un bail durable, découvre le dossier spécial `\Drafts`
(y compris dans un Gmail en français) et recherche l'identifiant stable avant
chaque APPEND. Il réutilise le brouillon existant sans modifier son contenu ; un
brouillon édité peut aussi être retrouvé par son fil et son message parent.
Les échecs restent visibles et sont repris avec un délai croissant plafonné à
une heure. Les brouillons créés sont revérifiés périodiquement ; une suppression
manuelle est respectée. Les anciennes propositions sont marquées obsolètes,
sans suppression des brouillons Gmail ni des modifications manuelles.

Une preuve dans « Envoyés » rapproche un envoi de l'application de son job,
y compris lorsqu'une tentative SMTP était incertaine. Un envoi manuel clôt les
cycles concernés, sans effacer l'historique ni bloquer la rédaction d'une réponse
à un message reçu ensuite. Les annulations de jobs sont répercutées sur les
statuts des messages.

Validation : tests unitaires IMAP/Gmail/dispatch/brouillons avec services simulés,
`db/tests/039_reply_reliability.sql` et les recettes 034/036 sur branche Neon isolée.
Aucun de ces tests n'envoie d'email externe. La recette de fil/alias Gmail reste
à distinguer d'une confirmation IMAP d'existence d'un brouillon.

## Délais, métriques et validation SMTP (040)

Le calcul `app.prospection_earliest_at(message_id)` est commun à la programmation
manuelle et automatique, à la réservation et au dernier contrôle SMTP. Il requiert
l'étape précédente techniquement confirmée : R1 à J0 + 3 jours, puis +7, +7,
+14 et +14 jours. Les fenêtres horaires peuvent repousser ces échéances. Un job
ancien ne permet pas de contourner l'arrêt, la pause ou l'état de conversation.
Les dates réelles des envois passés, même prématurés, restent intactes.

Les affectations A/B/C ne deviennent exposées qu'à confirmation d'un envoi ; un
test par étape attend l'envoi de cette étape. `smtp_accepted` garde son sens de
nombre d'emails ; `contacted_prospects` et `replied_prospects` sont les dénominateurs
uniques des seuils. Les comptes de messages et de prospects ne sont pas confondus.
L'exposition historique est recalculée d'après les envois confirmés.

Les indicateurs d'activation du suivi sont figés sur chaque email avant envoi.
Une mesure absente ou un suivi désactivé affiche « Non mesuré » / « — ». Les
envois historiques sans preuve d'activation restent inconnus. La répartition
utilise la capacité consommée et la dernière utilisation des comptes admissibles,
avec priorité aux J0 éligibles (041), en conservant les expéditeurs fixes choisis.

Pour une relance ou réponse automatique, le transport SMTP transmet le corps
puis relit Gmail et vérifie Neon avant de terminer DATA. Un contrôle négatif
ferme la connexion sans transmettre le terminateur qui valide le message. Une
panne de contrôle diffère le job sans épuiser son budget de reprises. Le test
`smtp-gate.test.ts` utilise un serveur SMTP local et vérifie qu'aucun message
bloqué pendant DATA n'est accepté. La course résiduelle entre ce tout dernier
contrôle et l'acceptation distante ne peut pas être supprimée par une transaction
commune à Gmail et Neon ; une acceptation déjà donnée ne peut être rappelée.

Depuis 047, le worker conserve aussi les échanges de correspondance sans campagne
pour la boîte unifiée ; voir `docs/UNIFIED_MAILBOX.md`. Les newsletters automatiques
sans rapport font avancer le curseur sans être recopiées. Le nettoyage historique nécessite l'accord
explicite du propriétaire et exclut toutes les références du CRM.


## Priorité J0 (041)

La programmation et la réservation donnent désormais la priorité aux J0 de
prospection éligibles devant les relances, y compris lors du choix du compte.
À priorité égale, l'équilibrage entre comptes et l'ordre chronologique existants
restent applicables. Les relances demeurent en attente du quota disponible ;
elles ne sont ni annulées ni avancées. Un flux continu de J0 peut donc les
repousser : il n'y a pas de réservation artificielle de quota pour les relances.
Cette règle remplace les anciennes mentions de priorité aux relances.
Validation : `db/tests/041_initial_message_priority.sql`, sans envoi externe.

## Interactions avancées (042)

Options facultatives dans « Suivi des interactions » : réouvertures/fréquence et
délai ouverture→clic approximatif. Elles n'ajoutent aucun pixel, script, requête
périodique, cookie, nouvelle URL ou prestataire aux emails. Le texte alternatif,
le pixel unique signé et les redirections existants sont conservés. Aucun impact
nul sur le spam ne peut être garanti : les traceurs existants peuvent déjà avoir
un effet selon la messagerie. Désactiver ouvertures/clics retire le suivi des
prochains envois ; le nouveau traitement n'augmente pas leur contenu.

Les compteurs historiques restent dans `tracking_events`. Une chronologie
nouvelle est agrégée par heure et classe d'agent dans `interaction_buckets` :
aucune adresse IP, User-Agent brut ni identifiant d'appareil n'y est stocké.
`sync-mailboxes` purge jusqu'à 1 000 lignes expirées à chaque passage, via un
index temporel, au-delà de 90 jours ; aucun nouveau cron n'est ajouté. Les vues
ignorent aussi immédiatement les lignes hors fenêtre. Les rôles IA accèdent
uniquement aux agrégats de campagne/variante et à la chronologie horaire agrégée.

Les statistiques sont indicatives. Les chargements répétés ne prouvent pas des
lectures répétées. Les proxys/caches masquent ou préchargent des ouvertures. Le
délai ouverture→clic exclut les classes proxy/robot mais reste approximatif : un
navigateur apparent ne garantit pas un humain. Aucun temps de lecture réel n'est
mesurable dans un email Gmail standard ; la valeur reste indisponible. Le suivi
historique ne permet pas de reconstruire des horodatages individuels manquants.

Conformité examinée au 1er novembre 2026 : la CNIL distingue le consentement aux
traceurs de l'autorisation de prospection, y compris en B2B, et exige une analyse
par finalité. L'exemption de délivrabilité est encadrée et n'autorise pas à elle
seule l'optimisation marketing des variantes. Aucun registre ni blocage de consentement n’est ajouté ; le rappel des obligations a été retiré des paramètres à la demande du propriétaire. La minimisation technique n'est pas une certification
de conformité de l'usage : information, base légale, consentement lorsqu'il est
requis, retrait et exercice des droits restent à organiser par le responsable.

Sources : https://www.cnil.fr/fr/recommandation-pixel-suivi-courriels et
https://www.cnil.fr/fr/faq-recommandation-pixels-courriers-electroniques ; limites
techniques des préchargements : documentation Apple Mail Privacy Protection.

Recette : `db/tests/042_advanced_interactions.sql`, tests unitaires du pixel,
options de campagne et affichage des données manquantes. Aucun email réel n'est
envoyé pour ces tests. Les métriques n'affectent ni la validation, ni les délais,
ni les plafonds, ni la priorité J0/R1–R5.


## Mesure de durée par flux (043)

La case « Mesurer le temps de lecture » remplace l’URL du pixel unique par
`/t/r/:token` pour les futurs envois de prospection (les réponses conservent le pixel ordinaire). L’ancien `/t/o/:token` et les jetons déjà
envoyés restent valides. Ouvrir/clic/fréquence/délai restent indépendants ; la
durée nécessite seulement les ouvertures. Le texte alternatif, le nombre
d’images, le domaine et les liens ne changent pas. Aucun JavaScript, cookie,
identifiant d’appareil ou appel tiers n’est ajouté dans l’email.

Une Edge Function délivre un GIF de moins de 400 octets, progressivement, pendant
50 secondes maximum, avec une résolution d’une seconde. La fermeture est observée
via l’annulation du flux/de la requête. L’Edge envoie un appel court de début et
un appel court final au backend, protégé par `READING_EDGE_SECRET` ; jamais un
appel ou une écriture par seconde. Ni connexion Postgres ni Function Node ne
reste ouverte pendant les 50 secondes. L’Edge ne reçoit pas DATABASE_URL.
La formule gratuite Netlify du projet ne permet pas les scopes sélectifs : le
secret utilise les scopes disponibles et reste privé (aucun préfixe VITE_).

Historique 043, restriction supprimée en 045 : seuls les agents annonçant explicitement Thunderbird ou Outlook bureau entraient
dans le groupe de clients candidats directs. Les autres, y compris les UA
Mozilla/Safari génériques pouvant être Apple MPP, ne sont pas promus en humains.
Un candidat direct reste une estimation par connexion, pas une garantie que
le message était visible ou lu. La compatibilité de chaque version de client
mail doit être vérifiée dans le client ; une recette HTTP n’est pas une recette
Thunderbird/Outlook/Gmail. Les coupures réseau sont une limite intrinsèque.

Une ligne au plus par email et classe de client empêche les relectures/rejeux
multiples. Le backend sérialise l’allocation du budget : 100 flux longs par jour
UTC, 2 000 par mois UTC, 8 simultanés (leases 60 s). En cas de limite, erreur ou
client incompatible (avant 045) : GIF statique et absence de durée, sans bloquer l’envoi. Depuis 045, les classes incertaines sont aussi mesurées dans le même budget.
Les seules ressources supplémentaires par mesure longue sont une invocation
Edge et un appel final Node (le début remplace le suivi d’ouverture existant).
Le budget limite cette hausse ; il n’affirme pas connaître la consommation de
toutes les autres fonctions du compte. Aucun service payant ni nouvel abonnement.

Une fin à 50 s est censurée (≥50 s), exclue de la moyenne des durées non plafonnées.
Un rapport manquant, incohérent ou trop tardif n’est jamais converti en zéro.
Les statistiques par variante donnent le même poids à chaque prospect, puis
agrègent les durées de ses messages ; elles montrent la couverture, les plafonds
et les exclusions. Les tables brutes sont privées ; l’IA ne lit que
`agent_api.reading_metrics`. Conservation 90 jours via `sync-mailboxes` existant.

Sources techniques :
- https://guides.altcraft.com/en/user-guide/communication-channels/email/email-tracking/
- https://help.litmus.com/article/164-analytics-engagement-metrics
- https://docs.netlify.com/build/edge-functions/limits/
- https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/how-credits-work/

Validation : `db/tests/043_reading_duration.sql`, tests du flux, de la signature,
du backend privé, des options et statistiques. Test réseau réel du 1er novembre
2026 sur un déploiement Netlify isolé : annulations reçues à 7 352 et 17 977 ms,
plafond serveur à 50 056 ms. Identifiants synthétiques, aucun email ni prospect
réel. Ces résultats valident le transport navigateur → Netlify, pas une lecture
humaine dans un client mail. Les tests SQL utilisent uniquement des fixtures
annulées sur une branche de validation.

Recette HTTP complète sur la prévisualisation de la fonctionnalité : flux lus
pendant 7 404 ms, 18 001 ms et 50 061 ms ; durées enregistrées dans Neon à 7 s,
18 s et ≥50 s. Deux clients incompatibles ont reçu le GIF statique (42 octets)
sans durée. L’agrégat retourne 2 mesures non plafonnées, 1 prospect unique,
12,5 s de moyenne, 1 plafond, 2 exclusions et aucun échec. Le GIF complet fait
287 octets et se décode en une image 1×1 valide. L’empaquetage Edge hors ligne
local est bloqué par l’accès réseau au composant Netlify ; le même code a été
construit et exécuté avec succès sur Netlify. Les fixtures HTTP sont isolées sur
la branche Neon de validation ; aucune statistique réelle n’est alimentée par
ces essais.


### Analyses indépendantes (044)

Le délai ouverture-clic ne nécessite plus l’analyse des réouvertures, ni dans
l’interface ni à l’envoi ni dans Neon. Il nécessite uniquement les ouvertures et
les clics, activés au départ de l’email et dans la campagne lors de la collecte.
Les réouvertures et le temps de lecture nécessitent seulement les ouvertures.
Les préférences des analyses sont conservées si une collecte est désactivée ;
aucune collecte supplémentaire n’est activée automatiquement. Les observations
horaires sont partagées entre fréquence et délai, sans nouvelle requête, image,
ni reconstruction de l’historique. Les statistiques et règles de fiabilité restent
inchangées. Recette SQL : db/tests/044_independent_interactions.sql.


### Contextualisation ouverte (045, remplace les exclusions clients de 043)

Tous les demandeurs d’images sont admissibles aux mesures de connexion : proxys,
robots probables, clients inconnus compris. Les plafonds globaux 100/jour,
2 000/mois, 8 simultanés et 50 s restent inchangés. Le suivi utilise toujours le
pixel unique ; le contexte est enregistré dans le même appel SQL que l’ouverture,
agrégé par heure, sans UA brut ni IP, conservé 90 jours par le worker existant.

Lire `agent_api.open_context_metrics` et `agent_api.reading_context_metrics`
avec les statistiques générales et de variantes. `provider`, `transport` et
`probable_automation` sont des indices sur le demandeur de l’image. Google peut
être un proxy Gmail ; WebKit seul n’identifie pas Apple Mail et demeure
`apple_possible` (Chrome/Edge/Android ne suffisent pas à ce classement). Un
indicateur d’automatisation négatif signifie « non détecté », jamais humain
confirmé ; NULL désigne l’ancien historique sans contexte. Ne pas reconstituer
les clients anciens ni déduire la messagerie du domaine email du destinataire.

Les durées interrompues de toutes les classes sont conservées, y compris dans
la moyenne globale indicative ; les ventilations donnent les effectifs, moyennes
par prospect, plafonds, échecs et budget par profil. Une connexion plafonnée
signifie ≥50 s de téléchargement, pas de lecture. Les erreurs conservent leur
elapsed_ms technique en stockage, sans inventer une lecture ou un zéro.

L’IA doit contextualiser les signaux incertains, sans les écarter automatiquement.
Elle juge librement de leur utilité à partir des profils, de la couverture et des
résultats commerciaux, compare les variantes à composition de clients comparable,
et explique les incertitudes. Aucune pondération ou seuil de fiabilité arbitraire
n’est imposé. Une durée de proxy ou de robot décrit son chargement et ne prouve
pas l’attention humaine. Les anciennes observations sans durée sont conservées ;
les nouvelles données commencent à la prochaine observation admissible.

Recette : db/tests/045_contextual_interactions.sql (fixtures annulées sur branche
Neon), tests du classement et de l’affichage. Les envois et leur autorisation ne
sont pas modifiés.


### Trois options et analyses automatiques (046, remplace les options 042/044)

Seules ouvertures, clics et durée de lecture sont configurables. Les réouvertures
et leur fréquence sont analysées automatiquement depuis les ouvertures ; le délai
ouverture-clic se calcule lorsque ses horodatages sont disponibles. Les anciens
champs advanced_interactions_enabled/read_delay_enabled restent acceptés pour
compatibilité mais ne pilotent plus la collecte ni le calcul. Aucun changement
rétroactif des emails, aucune reconstitution de données manquantes. Les données
déjà présentes restent analysables quand la collecte future est désactivée.

La collecte vérifie toujours la confirmation technique, les options de sources
figées au départ et les sources actuellement autorisées dans la campagne. Le
worker fige les indicateurs secondaires depuis ces sources pour les nouveaux
envois. Les compteurs horaires et le pixel existants sont réutilisés. Durées,
contextes clients/proxys/automatisation, quotas, 90 jours de rétention et fiabilité
restent inchangés. Recette : db/tests/046_automatic_interactions.sql.

## Réponses HTML et récupération du contenu

La synchronisation convertit le HTML en texte lorsque la partie texte est absente
ou blanche. Le worker IMAP existant répare aussi au maximum cinq anciennes
réponses non analysées et sans cycle commencé par passage, indépendamment des
curseurs Gmail. Il conserve le HTML, les identifiants et les dates de réception.
Une mise à jour concurrente, une analyse ou un cycle commencé empêche l'écrasement.
Une empreinte du HTML empêche les tentatives répétées sur un contenu réellement
vide ; aucun contenu ni classement n'est inventé. Les compteurs `recoveredReplies`
et le journal `reply_content_recovery_failed` rendent la récupération observable.

La planification relit l'état actuel des files à chaque passage, signale les
sources bloquées avec leur ancienneté et vérifie les opérations avant clôture.
Le worker brouillons journalise ses confirmations avec un paramètre de boîte
explicitement typé ; un échec de journalisation est visible via
`gmail_draft_audit_failed` et ne provoque pas une deuxième création Gmail.
Aucune migration, réactivation de campagne ou modification du mode de réponse
n'est nécessaire pour cette correction.

## Distinguer les brouillons des envois Gmail

Une copie dans « Tous les messages », une adresse From appartenant à un compte
connecté et l'en-tête Date ne constituent jamais une preuve d'envoi. La collecte
écarte les marqueurs de brouillon des flags IMAP et des labels Gmail. Seuls un
passage explicite dans le dossier Envoyés ou le label système Sent permettent
la réconciliation d'un envoi ; cette provenance est conservée dans `sentProof`.

Le worker brouillons vérifie les dossiers Gmail pour les anciens brouillons
internes faussement importés comme envois depuis All Mail. Une preuve Sent réelle
interdit la reprise. En présence d'un brouillon ou de sa copie interne non envoyée
vérifiée, il conserve l'ancienne ligne comme trace annulée, retire sa fausse
confirmation et reprend le cycle de brouillon sans relancer les séquences de
prospection. Une recherche Gmail incomplète n'est jamais assimilée à une absence.
La création n'est confirmée qu'après relecture du dossier Brouillons et de ses
marqueurs. Le contenu d'un brouillon existant n'est pas remplacé.

## Conservation des brouillons lors des actualisations

L'actualisation périodique de la boîte mail utilise `syncMailboxDraft` en mode
`observe`, avec un verrou IMAP en lecture seule : elle ne crée, ne remplace et
ne supprime aucun brouillon. Un brouillon découvert dans Gmail reste un contenu
externe à accepter dans l'éditeur, même si le texte local est vide. Une nouvelle
actualisation ne transforme pas sa découverte en autorisation de suppression.

Seul un travail `draft` correspondant à la version actuelle d'une sauvegarde
de l'éditeur utilise le mode `save`. Un conflit Gmail non résolu bloque cette
écriture. Une suppression explicite reste possible pour un brouillon identifié
dont l'empreinte n'a pas changé. Les recherches dans le dossier système Brouillons
ne dépendent pas du flag IMAP Draft, parfois absent sur les copies Gmail.

Le journal `mailbox_draft_synced` indique le mode, la présence distante et le
conflit, sans recopier le corps du message. `gmail_draft_reconciled` conserve
l'UID relu, l'absence éventuelle et la vérification réelle du fil. La recette
doit couvrir plusieurs actualisations après la découverte d'un brouillon IA
avec un éditeur local vide, ainsi que la suppression explicite d'un brouillon
inchangé et la protection d'une modification faite dans Gmail.

## Reprise des rédactions IA (049)

La migration 049 est additive. Elle ne modifie ni les passes archivées, ni les
attributions, campagnes, validations, autorisations d'envoi ou emplois d'outbox.
La file `agent_api.pending_prospect_writing` réunit candidats, réservés sans cycle,
cycles à reprendre et cycles terminés à finaliser. Le contrat et les instructions
horaires imposent un passage sur le stock avant le sourcing et un parcours
équitable entre campagnes, avec une seule passe par prospect et run.

Le nombre de messages est figé par la première séquence du cycle. Les anciens
cycles ayant déjà produit une sortie complète conservent cette sortie comme
référence. Les modèles intégralement vierges conservent six étapes par défaut.
Les emplacements finaux vides d'une séquence courte restent vides ; un trou dans
les étapes actives et l'ajout d'une relance désactivée sont refusés. La RPC de
validation expose les champs invalides avant archivage. La finalisation ne crée
que les messages actifs, reste idempotente et conserve la validation manuelle.
La révision CRM est adaptée au nombre réel de messages et préserve l'historique.
Après la confirmation de la dernière étape active, aucune échéance de relance
fictive n'est conservée ; les délais intermédiaires existants restent appliqués.

Recette isolée : `db/tests/049_prospect_writing_recovery.sql` vérifie reprise après
échec, trois passes sur des runs distincts, rejeu, absence de finalisation
prématurée, séquence courte sans rappel supplémentaire, révision manuelle,
progression 1/6 vers 2/6, conservation des archives et absence de job d'envoi.
Les nouveaux affichages distinguent compteur réel, erreur à reprendre, cycle à
finaliser et historique manquant pour le contexte A/B exact. Ils n'utilisent
jamais le compteur d'une autre attribution pour combler un historique absent.

La recette du SELECT réel de l’interface est décrite dans
`db/tests/049_dashboard_progress.sql.template` : remplacer le jeton par le SELECT
prospects actuel de `dashboard.mts` avant exécution sur la branche isolée. Elle
vérifie attribution A sans état, état B plus récent, contenu A distinct et
conversation conservant explicitement le contexte de référence NULL.

## Configuration d'authentification des builds de production

`VITE_NEON_AUTH_URL` est une configuration publique injectée pendant la compilation
Vite. Une publication précompilée doit utiliser la valeur du contexte production
Netlify pendant `npm run build`, même si les Functions héritent correctement de
leurs propres variables serveur. La présence de cette variable dans Netlify au
moment de publier ne corrige pas un JavaScript déjà compilé.

Le build refuse maintenant une URL absente, invalide, locale ou non HTTPS. Le
repli localhost reste réservé au développement. Avant publication, vérifier que
le JavaScript compilé contient l'URL publique attendue et que les fichiers publiés
correspondent aux artefacts contrôlés. La branche et le chemin Neon Auth doivent
rester ceux de la production afin de conserver l'identité et les sessions.

## Placement sur boîtes témoins

Le panneau **Tests & réception** présente le taux de spam sur 7, 30 ou
90 jours, le nombre de tests, la couverture par messagerie et l’état des
diagnostics. Les classifications publiques d’Email Spam Tester passent par
GMass. Utiliser uniquement le message technique généré par le backend.
Le propriétaire peut consentir à un test unique ou autoriser les tests
techniques de l’agent pour un fournisseur. Les deux autorisations se
renseignent séparément.

Le worker `sync-placement` partage les créneaux Neon de trente minutes.
Il traite jusqu’à trois travaux dus et relit les rapports avec leur référence
stockée en privé. Après un SMTP accepté, une première lecture peut avoir
lieu dans le même réveil si le délai du fournisseur le permet. Une allocation ambiguë ou un SMTP ambigu ne déclenche
aucun renvoi automatique. Les délais de l’API et le plafond journalier de
placement sont suivis par service. Le cap local du test est de 40 boîtes.
Le worker planifie les échéances Email Spam Tester par compte à partir du
créneau de 8 h Europe/Paris. La cible par défaut est de trois tests par
semaine, week-end compris. Le réglage du compte et les ajustements motivés
à durée limitée sont exposés dans **Tests & réception**. Le quota de vingt
créations de placement par IP est calculé par journée UTC. Les tests
ponctuels et récurrents utilisent la même capacité. Le worker applique les
jours et plages d’envoi du compte aux diagnostics automatiques Inbox Check.
Le prochain travail dû est mémorisé dans Netlify Blobs. Une demande de test
ou une modification de fréquence invalide ce repère. Une vérification au
plus tard après quatre heures rattrape une invalidation manquée.
Les commandes d’envoi commercial et les autorisations globales gardent leur
rôle. Pour suspendre les nouveaux contrôles, mettre
`PLACEMENT_DIAGNOSTICS_ENABLED=false` dans les Variables Functions de Netlify.

## Modes de délivrabilité par adresse · migration 053

Dans Comptes Gmail, cliquer sur le mode de l’adresse. Le choix agit sur la
collecte locale et la file de placement. Les limites, pauses commerciales et
fréquences enregistrées sont conservées. Les expéditeurs existants restent en
mode Email Spam Tester. Une ancienne déclaration BobWork ou un dernier état
actif invite à vérifier l’arrêt. Cette indication ne prouve aucune activité.
Un changement annule les réservations locales en attente. Un SMTP déjà accepté
ou incertain peut encore produire un résultat, sans nouvel envoi.

Pour quitter un préchauffage, utiliser la commande explicite de pause, ou
vérifier le compte sur le site puis confirmer la pause. La commande agit
immédiatement, même en cas d’annulation ultérieure de l’édition. À défaut de
confirmation, le suivi peut être désactivé et l’arrêt reste à vérifier avant de
choisir un autre préchauffage. Les activations et les plafonds externes restent
chez les fournisseurs. L’arrêt d’urgence de Prospection 95 protège ses propres
envois. Il faut aussi interrompre les préchauffages externes chez le fournisseur.

- BobWork conserve son accès serveur et la synchronisation groupée toutes les
  six heures si au moins une adresse l’utilise. Vérifier les places et les
  conditions du compte sur [BobWork](https://emailwarmup.bobwork.ai/api).
- L’[offre gratuite TrulyInbox](https://www.trulyinbox.com/pricing/) prévoit une
  boîte et dix messages quotidiens. La [documentation v2](https://dev.trulyinbox.com/docs/migration)
  exclut l’API du gratuit. Après connexion Google chez TrulyInbox, saisir
  les journées UTC complètes dans Tests & réception. Un relevé manuel reste
  distinct du relevé API. Le total privilégie l’API en cas de doublon.
- Si l’offre donne accès à l’API, renseigner l’espace numérique et la clé v2
  individuelle dans le formulaire sécurisé. Les droits `accounts:read` et
  `analytics:read` permettent de vérifier l’adresse et de lire le
  [rapport de trente jours](https://dev.trulyinbox.com/docs/reports/account-stats).
  Le droit `warmup:manage` est facultatif pour la [pause](https://dev.trulyinbox.com/docs/warmup/pause).
  Le worker existant `sync-bobwork` relève les journées terminées une fois
  par jour UTC, par lots de vingt comptes, quatre lectures simultanées.
  Les quotas retardent la prochaine lecture. Une erreur de droits, de formule
  ou d’identité bloque les lectures automatiques jusqu’à une nouvelle validation
  de la clé. Retirer la clé dans l’éditeur la retire du service local. Pour
  la révoquer chez TrulyInbox, utiliser aussi son espace de gestion.

Recette sur une branche isolée avec `db/tests/050_placement_checks.sql` à
`db/tests/053_deliverability_modes.sql`, puis `db/verify.sql`. Pour un retour
arrière, privilégier la désactivation locale par adresse. Conserver la migration
et le filtrage BobWork du worker. Un ancien worker lit toutes les boîtes.

## Profil Kernel par boîte TrulyInbox · migration 054

Les [conditions TrulyInbox, § 5](https://www.trulyinbox.com/terms/) réservent
l’accès automatisé à leur API. Par défaut, le propriétaire utilise le navigateur
interactif et reporte lui-même les chiffres. La création d’un profil ne vaut
ni autorisation de lecture ni confirmation d’une session valide.

1. Dans Comptes Gmail, modifier la délivrabilité et choisir TrulyInbox.
   Copier le prompt dans une conversation ChatGPT privée avec le connecteur
   Kernel-TrulyInbox. Vérifier que la vue de contrôle ouvre directement [la connexion TrulyInbox](https://my.trulyinbox.com/login), puis vérifier
   la boîte et confirmer la fin de la connexion. Le profil contient les données
   de session. Protéger l’accès à l’organisation Kernel et au lien temporaire.
2. Enregistrer uniquement l’identifiant du profil dédié dans l’application.
   Dans Tests & réception, saisir les statistiques d’une seule période.
   Les instantanés manuels ou Kernel ne s’ajoutent jamais aux totaux quotidiens.
3. Seulement sur dérogation explicite de TrulyInbox, cocher la confirmation et
   renseigner sa date de fin incluse (Paris). La tâche ChatGPT existante lit les
   échéances en lot. La base réserve au plus un passage par période de sept jours
   civils et par association. Une clé API configurée désactive cette lecture.
   Le mandat actif figure dans [le contrat de l’agent](../AGENT_DELIVRABILITE.md).
4. Une demande de connexion, une mauvaise boîte, un accès restreint ou un
   connecteur manquant suspendent les tentatives. Résoudre le problème puis
   réutiliser le prompt du même profil et confirmer le rétablissement dans
   l’application. Une réservation interrompue devient caduque après deux heures.
   Les erreurs transitoires attendent l’échéance hebdomadaire suivante.

Décocher l’autorisation pour arrêter les lectures ou effacer l’identifiant pour
dissocier le profil. Le changement de mode annule l’autorisation. L’historique
reste en base. Pour révoquer une session à la source, intervenir également dans
TrulyInbox et Kernel. Voir la documentation sur les [profils persistants](https://www.kernel.sh/docs/browsers/profiles/save-and-reuse)
et la [vue de contrôle](https://www.kernel.sh/docs/browsers/live-view).

Appliquer 054 avant le code applicatif et la mise à jour de la tâche existante.
Sur branche temporaire, exécuter `db/tests/054_truly_kernel.sql` et
`db/verify.sql`. Comparer la file sortante avant et après lorsque des travaux
existaient déjà. Pour revenir en arrière, restaurer le mandat précédent, retirer
les autorisations dans l’interface et restaurer le déploiement précédent.
Conserver la migration et l’historique.
