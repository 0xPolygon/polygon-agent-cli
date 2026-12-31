---
'@polygonlabs/agent-cli': patch
'@polygonlabs/agentconnect-ui': patch
---

Polymarket buys and sells now need the full outcome name. A partial name, or "yes" or "no" alone on an event with several entries, returns the choices instead of picking one, and a market's own labels are read before plain yes/no.
