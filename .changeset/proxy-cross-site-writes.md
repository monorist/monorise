---
"@monorise/proxy": patch
"monorise": patch
---

The proxy refuses writes another site could make with a visitor's cookies, and ticket requests encode their IDs.

- **Cross-site writes.** `createProxyHandler` answers `403 CROSS_SITE_REQUEST` to a write to Core's own routes from another origin, unless it's sent as `application/json`, which a browser sends only after a CORS preflight. An app on another origin that sends a write with no body needs that header too. Servers, the same origin and custom routes (`/app/*`) are unaffected.
- **Ticket requests.** `generateWebSocketTicket` encodes `entityType` and `entityId`, so an ID can't change which Core route is called. It and `closeWebSocketConnections` throw on an empty, `.` or `..` ID.
