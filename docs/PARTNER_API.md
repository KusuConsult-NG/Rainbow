# The partner-agency API

Plateau Eye lets each partner agency's own systems read the security picture,
read-only. The agencies are the Police, Army, DSS, NSCDC, FRSC and Operation
Enduring Peace (OPSH). Agency staff keep using the liaison desk in the HQ
console. This API is for an agency's systems and assistants.

## Getting a key

HQ issues a key in the console: **Partner API → choose the agency → name the
system → ISSUE KEY**.
- The key is shown once. Copy it into the agency system's secret store
  straight away. Plateau Eye keeps only a hash of it.
- A lost key cannot be recovered. HQ revokes it and issues a new one.
- HQ can revoke a key at any time, and it stops working at once.

Every call, accepted or refused, appears in HQ's query log. A key is limited
to 60 calls a minute.

## What an agency sees

| | |
|---|---|
| Incidents handed to the agency | Type, status, severity, LGA, ward, position, times. Nothing about who reported them: read that on the liaison desk. |
| The rest of the state | Open incidents per ward and their categories, as counts only: nothing about any one incident. |
| Fires seen from space | NASA FIRMS VIIRS detections from the last 48 hours, nominal or high confidence. Most are farm burning. |

The database enforces this, not the API. It never returns a complaint
against security personnel, not even as a count. Advisories, check-in counts,
burn evidence and anyone's live position are not in the API.

## REST

Send the key as a bearer token:

```bash
curl -fsS https://<console-host>/api/partner/v1/picture \
  -H "Authorization: Bearer $PLATEAU_EYE_KEY"
```

```bash
curl -fsS "https://<console-host>/api/partner/v1/incidents?since=2026-11-28T00:00:00Z" \
  -H "Authorization: Bearer $PLATEAU_EYE_KEY"
```

`since` can go back up to 30 days and defaults to 7. Errors return
`{"error": …}`, with these statuses:
- 401 for a missing, unknown or revoked key;
- 429 when the key has made more than 60 calls in a minute;
- 400 for a bad `since`.

## MCP

The same two queries are tools on an MCP server, so an agency's assistant can
ask them directly:
- endpoint: `POST https://<console-host>/api/partner/mcp` (Streamable HTTP,
  JSON responses);
- header: `Authorization: Bearer <key>`;
- tools: `get_picture` (no arguments) and `list_incidents` (optional `since`).

The server has no tool that changes anything.
