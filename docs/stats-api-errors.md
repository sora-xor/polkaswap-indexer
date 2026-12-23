# Statistics recovery API errors

The canonical statistics/history API reports expected read availability through
GraphQL error codes. HTTP status remains the normal GraphQL execution status;
clients must inspect `errors` and must not treat a rejected request as an empty
successful result.

| Code | Meaning | Client behavior |
| --- | --- | --- |
| `STATS_ENTITLEMENTS_UNAVAILABLE` | Recovery entitlements are not certified in statistics/history mode. | Keep points, referral rewards, burn claims and TS estimates unavailable. |
| `STATS_CORE_NOT_READY` | The current core projection is pending or the pipeline is not ready. | Discard the result and retry a fresh complete query after readiness returns. |
| `STATS_CORE_CHANGED` | A refresh changed the captured projection or operation generation during the request. | Discard every result from that operation and retry the complete query. |

The entitlement message is exactly
`Canonical stats/history: entitlements are unavailable in canonical stats/history mode`.
The pending message is exactly
`Canonical stats/history: core views are not ready at the current checkpoint`.
Refresh races use
`Canonical stats/history: core view changed during the read`, or the existing
operation-specific generation/capability retry message, with `STATS_CORE_CHANGED`.
These errors do not grant readiness, certify missing history, or permit cached
entitlement fallbacks.

`StatsPublicReadError` represents only the three expected read conditions.
Resolvers convert that type to an intentional `GraphQLError` before and after
materialization, including the point and TS wrappers. Ordinary admission,
checkpoint integrity, repository and write-policy errors remain private and are
still masked by Yoga as `INTERNAL_SERVER_ERROR`. The handler does not disable or
broaden error masking, and matching an error's text or `code` property alone
never makes it public.

`tests/stats-graphql-errors.spec.ts` calls the production handler's `yoga.fetch`
with an in-memory repository, without opening a listener or contacting external
services. It covers all six entitlement-denial request shapes, pending and
mid-read refreshes, operation generation changes, successful reconciled reads,
and masking of ordinary internal failures.
