---
paths:
  - "apps/poste/src-tauri/**"
---

# Tauri

- **Tauri v2** uniquement ; vérifier chaque API dans la documentation v2.
- **Rust minimal** : trousseau, fichiers, notifications, mises à jour, pont PowerSync. La logique métier n'est pas ici.
- **Capacités au plus juste** : chaque permission accordée est justifiée ; aucune fenêtre n'accède à une URL distante avec l'IPC.
- **CSP stricte** ; aucune ressource chargée depuis Internet (police embarquée).
- **Secrets locaux** : dans le trousseau du système seulement. Une entrée par poste : le jeton de rafraîchissement, l'adresse de l'instance, le vérificateur Argon2id du mot de passe et l'état du verrou (le compte de la base est dans un fichier à côté d'elle, sans secret). Jamais le mot de passe ; aucune commande ne rend le jeton à l'interface. Échec d'accès → retour à la connexion, sans plantage.
- **Ouverture d'un fichier** : commande Rust par identifiant de document (`ouvrir_document_cache`), jamais une permission donnée à la page.
- **WebDriver embarqué** : derrière une feature Cargo de test, absent des builds distribués ; un test de la CI le vérifie.
- **Mises à jour** : binaire par le module officiel ; interface par le plugin de mise à jour à chaud copié dans le dépôt ; signatures vérifiées dans les deux cas.
- **Multiplateforme** : répertoires de données via l'API de Tauri ; comportement vérifié sous Windows en local et sous macOS en CI.
