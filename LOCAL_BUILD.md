# Fixed producer identity and internal authentication transport

Private result writes require `PRIVATE_RESULT_PRODUCER_ISSUER` to specify the issuer expected by the server. It must match the issuer in the authenticated introspection response exactly. Missing or invalid configuration returns HTTP 503 before the private PUT.

For example, the public issuer can be `http://localhost:28080/realms/kommonitor` while the internal transport uses `KEYCLOAK_AUTH_SERVER_URL=http://auth:8080/` and `KEYCLOAK_REALM=kommonitor`. Token acquisition and introspection use only the internal transport configuration. The public issuer URL is never used for HTTP requests.

`PRIVATE_RESULT_PRODUCER_ISSUER` must be a canonical absolute HTTP or HTTPS URL without credentials, a query, a fragment or a trailing slash. Its path must end with `/realms/` followed by the URL-encoded value of `KEYCLOAK_REALM`. The service does not silently normalize the issuer. A public path prefix may differ from the internal transport prefix. Request, job and queue data cannot supply this configuration.

The existing fixed client, subject, audience, role and time constraints still apply, as does the separate private secret file. Authorization for ordinary user requests and for limited technical accounts follows the existing rules. No additional keys or dependencies are required.
