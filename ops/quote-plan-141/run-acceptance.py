"""Run the installed controller's unmodified API acceptance on the permanent writer and the public route.

It holds the controller lock, refuses an unfinished campaign handoff, and changes no unit, route or data. It
calls ``controller.verify_api`` for port 4039 and the public hostname against the currently selected campaign
snapshot, exactly as a campaign handoff does, with no substitution of any read.

Usage (root): python3 -I -B run-acceptance.py <output.json>
"""
import fcntl
import json
import sys
import time
from pathlib import Path

RELEASE = Path('/srv/services/pi-stats-recovery-20261107/campaign-admission-v1/release')
sys.dont_write_bytecode = True
sys.path.insert(0, str(RELEASE))
import controller as c  # noqa: E402
import host as h  # noqa: E402


def main(out):
    with (h.STATE / 'controller.lock').open('a') as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        h.require(not c.JOURNAL.exists(), 'unfinished campaign handoff')
        inventory = h.sha((h.CODE / 'ARTIFACTS.sha256').read_bytes())
        runtime = h.verified_runtime()
        package, pin = c.selected()
        results = {}
        for endpoint, timeout in ((4039, 680), ('public', 150)):
            started = time.time()
            result = c.verify_api(endpoint, c.served_input(pin), timeout)
            results[str(endpoint)] = {'passed': True, 'seconds': round(time.time() - started, 1), 'result': result}
        record = {'schema': 'pi-runtime-141-acceptance-v1', 'controllerInventory': inventory,
                  'runtimeSha256': runtime.runtime_sha, 'runtimeDropSha256': runtime.drop_sha,
                  'acceptanceModule': [str(runtime.incoming_verifier), runtime.incoming_verifier_sha],
                  'quotePlanSha256': runtime.quotes.sha256 if runtime.quotes else None,
                  'campaignPackage': package.name, 'campaignPin': pin, 'substitutions': [],
                  'results': results, 'finishedAt': int(time.time())}
        h.record(Path(out), record)
    prices = {k: v['result']['currentPrices'] for k, v in results.items()}
    print(json.dumps({'sha256': h.sha(Path(out).read_bytes()),
                      'quotePlans': {k: p['quotePlans'] for k, p in prices.items()},
                      'coreBlocks': {k: p['coreBlock'] for k, p in prices.items()},
                      'seconds': {k: v['seconds'] for k, v in results.items()}}))


if __name__ == '__main__':
    main(sys.argv[1])
