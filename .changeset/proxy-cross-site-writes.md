---
"@monorise/proxy": patch
"monorise": patch
---

The proxy refuses writes another site could make with a visitor's cookies, and ticket requests encode their IDs.

- **Cross-site writes.** `createProxyHandler` answers `403 CROSS_SITE_REQUEST` to a `POST` to Core's own routes from another origin, unless it's sent as `application/json`. A browser sends JSON, and any `PUT`, `PATCH` or `DELETE`, only after a CORS preflight, so those are still taken. An app on another origin that sends a `POST` with no body, such as linking two entities with no data, must send `{}` as JSON instead. Servers, the same origin and custom routes (`/app/*`) are unaffected.
- **Ticket requests.** `generateWebSocketTicket` encodes `entityType` and `entityId`, so an ID can't change which Core route is called. It and `closeWebSocketConnections` throw on an empty, `.` or `..` ID.
