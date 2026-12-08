# Partnerdaten (server/data/partners.json) aktualisieren: fehlende Umschreibungen per LLM, Nachbarn nach
# Bedeutung und Bild per Embeddings, Klang-Partner – danach die Prüfung gegen die Liste.
# Braucht einen API-Key für mittwald AI Hosting in LLM_API_KEY (ersatzweise MITTWALD_AI_API_KEY).
.PHONY: partners
partners:
	LLM_API_KEY="$${LLM_API_KEY:-$$MITTWALD_AI_API_KEY}" node scripts/build-partners.js
	node scripts/build-partners.js --check
