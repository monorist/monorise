---
"@monorise/proxy": patch
"monorise": patch
---

The proxy refuses writes another site could make with a visitor's cookies, and paths a deployed Core would read differently from its rules.

- **Cross-site writes.** `createProxyHandler` answers `403 CROSS_SITE_REQUEST` to a `POST` to Core's own routes from another origin, unless it's sent as `application/json`. A browser sends JSON, and any `PUT`, `PATCH` or `DELETE`, only after a CORS preflight, so those are still taken. An app on another origin that sends a `POST` with no body, such as linking two entities with no data, must send `{}` as JSON instead. Servers, the same origin and custom routes (`/app/*`) are unaffected.
- **Ticket requests.** `generateWebSocketTicket` encodes `entityType` and `entityId`, so an ID can't change which Core route is called. It and `closeWebSocketConnections` throw on an ID that would, or on an empty one.
- **Paths.** API Gateway decodes a path before Core reads it, so some encoded IDs reached Core as another ID or route than the rules had checked. `createProxyHandler` now answers 400 to a path segment, a custom route's included, that contains `/`, `\`, `?`, `#`, a control character or `%` with two hex digits, ends in a space, or is `.` or `..`. It refuses the same in an operation's `entityId` or `byEntityId` when the ID comes from the body, since a rule may look it up by path.
