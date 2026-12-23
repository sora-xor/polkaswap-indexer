# Verified incoming bridge counts

The historical counter repair counted every successful bridge multisig call. The canonical
worker counts an incoming transfer when a successful extrinsic actually moves assets and
deduplicates the synthetic mint for that extrinsic. For example, block 27,725,916 has
three successful multisig calls and one deposit.

The Stats API accepts an independently verified sparse history through
`STATS_INCOMING_BRIDGE_FILE` and `STATS_INCOMING_BRIDGE_SHA256`. The compact JSON must bind
the Stats admission, genesis, recovery policy, exact movement predicate and complete source
evidence digest. Each interval names its immediate neighbors and exact millisecond
timestamps. Movements are sorted by block and extrinsic index. Adjacent intervals must
agree on the joining boundary hashes and timestamps.

A BLOCK in a verified interval can report zero. Calendar counts use the exact half-open
query window and through-height, including when multiple blocks share a second. In Stats
mode the API reports no incoming total for uncovered historical windows. The independently
indexed live suffix uses the canonical writer's counts. Other snapshot metrics retain
their existing coverage rules. The read projection preserves the underlying records for
audit and rollback. New date ranges can be admitted after both source replays, through
the normal verified runtime configuration and public smoke checks.

A supplementary recovery interval must start at the exact admitted prefix or
extend a previously connected interval. The last historical block and first
recovery child are separate source boundaries. Their hashes and timestamp precision
must agree at the join. A calendar window crossing the recovery boundary can then
sum the verified movements on both sides, clipped to its own through-height. A
window entirely within the live writer's coverage uses its existing canonical count.
