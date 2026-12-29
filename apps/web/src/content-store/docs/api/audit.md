---
description: API documentation for security audit logging and monitoring
pubDate: '2026-05-09'
author: Pixelated Empathy Team
draft: false
toc: true
share: true
title: Security Audit API
---

# Security Audit API

The Security Audit API exposes workspace-scoped reads over the append-only
`audit_logs` table. It has two endpoints: aggregated metrics
(`/api/audit/metrics`) and paginated log records (`/api/audit/logs`).

## Authentication

Both endpoints require an authenticated session with the `admin` role. The
session token can be sent as the `auth_token` cookie or as a bearer token:

```bash
Authorization: Bearer your-jwt-token
```

Non-admin callers receive `403 Forbidden`; unauthenticated callers receive
`401 Unauthorized`. Results are always scoped to the caller's workspace
(`users.workspace_id`); events from other workspaces are never returned.

Every response, including errors, carries `Cache-Control: no-store`.

## Endpoints

### Get Audit Metrics

Retrieve aggregated audit event counts for a UTC time range.

```http
GET /api/audit/metrics?startTime=2026-12-29T00:00:00.000Z&endTime=2026-12-30T00:00:00.000Z&interval=day
```

#### Query Parameters

| Parameter | Type   | Required | Description                                                    |
| --------- | ------ | -------- | -------------------------------------------------------------- |
| startTime | string | yes      | Start of the range as an ISO 8601 timestamp                    |
| endTime   | string | yes      | End of the range as an ISO 8601 timestamp (inclusive)          |
| interval  | string | no       | UTC bucket interval: `hour`, `day`, `week`, or `month` (default `day`) |

Invalid timestamps, a `startTime` after `endTime`, or an unsupported interval
returns `400`.

#### Response

`200` returns a JSON array of buckets. Only buckets containing events are
returned; a valid range with no events returns `[]`. The bucket list is capped
at 1000 buckets.

```json
[
  {
    "bucket": "2026-12-29T00:00:00.000Z",
    "count": 3,
    "severity": {
      "LOW": 2,
      "MEDIUM": 1,
      "HIGH": 0
    }
  }
]
```

- `bucket` — UTC start of the truncated interval
- `count` — number of matching events in the bucket
- `severity` — matching event counts by severity (`LOW`, `MEDIUM`, `HIGH`)

#### Errors

- `400` — invalid `startTime`, `endTime`, or `interval`
- `401` — missing or invalid session
- `403` — caller is not an `admin` or has no workspace
- `503` with `Retry-After` — database temporarily unavailable
- `500` — unexpected server error (generic body; no SQL details)

### Get Audit Logs

Retrieve audit log records for the caller's workspace, newest first.

```http
GET /api/audit/logs?limit=100&offset=0&severity=HIGH
```

#### Query Parameters

| Parameter    | Type   | Description                                                              |
| ------------ | ------ | ------------------------------------------------------------------------ |
| limit        | number | Page size, default `100`, maximum `500`                                  |
| offset       | number | Rows to skip, default `0`, maximum `10000`                               |
| eventType    | string | Filter by stored `audit_logs.action` (for example `AUTH_SUCCESS`)        |
| userId       | string | Filter by `audit_logs.user_id`                                           |
| sessionId    | string | Match `resource_id` or `changes->>'sessionId'`                           |
| resourceType | string | Filter by `audit_logs.resource_type`                                     |
| status       | string | Filter by status: `success`, `failure`, or `error`                       |
| severity     | string | Filter by severity: `LOW`, `MEDIUM`, or `HIGH`                           |

Invalid pagination values or filter values return `400`.

#### Response

`200` returns the matching records and pagination metadata:

```json
{
  "logs": [
    {
      "id": "uuid",
      "timestamp": "2026-12-29T07:40:16.000Z",
      "createdAt": "2026-12-29T07:40:16.000Z",
      "eventType": "AUDIT_METRICS_READ",
      "action": "AUDIT_METRICS_READ",
      "userId": "user-uuid",
      "resourceType": "audit_metrics",
      "resourceId": null,
      "resource": { "type": "audit_metrics", "id": null },
      "status": "success",
      "severity": "LOW",
      "metadata": { "interval": "day", "count": 3 }
    }
  ],
  "pagination": {
    "limit": 100,
    "offset": 0,
    "total": 1,
    "hasMore": false
  }
}
```

`metadata` is the redacted JSONB object stored in `audit_logs.changes`; it
never contains tokens, cookies, passwords, emails, transcript text, or client
profiles.

## Event Types

Audit events are written through the redaction allowlist and stored with the
caller's workspace. Actions include:

- Authentication: `AUTH_SUCCESS`, `AUTH_FAILURE`, `AUTH_LOGOUT`
- Training journey: `TRAINING_SESSION_CREATED`, `TRAINING_SESSION_READ`,
  `TRAINING_MESSAGE_SENT`, `TRAINING_COACH_READ`, `TRAINING_COACH_GENERATED`,
  `TRAINING_FEEDBACK_GENERATED`, `TRAINING_RETRY_CREATED`
- Faculty review: `FACULTY_REVIEW_READ`, `FACULTY_FEEDBACK_CREATED`
- Exports: `EXPORT_REQUESTED`, `EXPORT_DOWNLOADED`
- Audit reads: `AUDIT_LOGS_READ`, `AUDIT_METRICS_READ`

Each audit read is itself audited: calling `/api/audit/metrics` writes
`AUDIT_METRICS_READ` and calling `/api/audit/logs` writes `AUDIT_LOGS_READ`
for the calling admin.

## Error Responses

### 400 Bad Request

```json
{
  "error": "Invalid interval; expected hour, day, week, or month"
}
```

### 401 Unauthorized

```json
{
  "error": "Authentication required"
}
```

### 403 Forbidden

```json
{
  "error": "Forbidden"
}
```

### 503 Service Unavailable

Carries a `Retry-After` header when the database is temporarily unavailable.

```json
{
  "error": "Audit metrics are temporarily unavailable"
}
```

### 500 Internal Server Error

```json
{
  "error": "Internal server error"
}
```
