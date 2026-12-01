"""Summarize a disposable-VM offline rehearsal (runs on the workstation).

usage: summarize_offline.py <report dir copied from the VM> <out dir>

Copies setup.json and run.json as vm-offline-setup.json and vm-offline-run.json, prep.json as vm-offline-prep.json,
and writes vm-offline-evidence.json: every assertion, the steps' exits, the halts, both comparisons, the sandbox
probes, the rollback unit, the tool digests and the VM-only substitutions, and what the run does not show.
"""
import json
import shutil
import sys
from pathlib import Path

REPORT, OUT = Path(sys.argv[1]), Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)
run = json.loads((REPORT / 'run.json').read_text())
setup = json.loads((REPORT / 'setup.json').read_text())
shutil.copy2(REPORT / 'setup.json', OUT / 'vm-offline-setup.json')
shutil.copy2(REPORT / 'run.json', OUT / 'vm-offline-run.json')
if (REPORT / 'prep.json').exists():
    shutil.copy2(REPORT / 'prep.json', OUT / 'vm-offline-prep.json')
steps = run['steps']
result = lambda name: (steps.get(name) or {}).get('result') or {}
halt, rollback_halt = result('halt'), result('rollbackHalt')
first, second = result('offlineCompare'), result('rollbackOfflineCompare')
pick = lambda value, keys: {key: value.get(key) for key in keys}
evidence = {
    'schema': 'pi-stats-backlog-offline-rehearsal-vm-evidence-v2',
    'what': ('The extended private-rehearsal tool run end to end in the disposable lima VM replica pi-backlog-rehearsal: check, '
             'start (the pinned copier into a recorded destination), catch-up, pause, resume, one backlog session, compare, halt '
             'with its sandbox probes and reference copy, offline comparison, rollback to the bridge-history layer, catch-up, '
             'halt, offline comparison again and cleanup.'),
    'allAssertionsHold': all(run['assertions'].values()),
    'assertions': run['assertions'],
    'steps': {name: {'exit': step['exit'], 'error': step['error']} for name, step in steps.items()},
    'toolDigests': run['toolDigests'],
    'vmToolDiff': run['vmToolDiff'],
    'startupBound': (result('start') or {}).get('startupBound'),
    'halts': {'session': pick(halt.get('halt') or {}, ('privateIndexed', 'liveIndexed', 'liveCheckpoint', 'liveInvocation', 'stop', 'graceful',
                                                      'failures', 'sessions')),
              'rollback': pick(rollback_halt.get('halt') or {}, ('privateIndexed', 'liveIndexed', 'liveCheckpoint', 'liveInvocation', 'stop', 'graceful',
                                                                 'failures'))},
    'sandboxProbes': run.get('sandboxProbes'),
    'liveEvidenceEnv': run.get('liveEvidenceEnv'),
    'references': {'session': pick(halt.get('reference') or {}, ('report', 'verified', 'secondsAfterIdle', 'liveInvocation', 'liveInvocationAfter')),
                   'rollback': pick(rollback_halt.get('reference') or {}, ('report', 'verified', 'secondsAfterIdle', 'liveInvocation', 'liveInvocationAfter'))},
    'comparisons': {round_: {**pick(value, ('passed', 'requiredIdentical', 'historyIdentical', 'windows', 'privateHeight', 'problems', 'exit')),
                             'comparator': pick((value.get('comparator') or {}).get('receipt') or {},
                                                ('checkpoint', 'windows', 'allowlisted', 'unexplainedTotal', 'keysScanned', 'sandbox')),
                             'properties': (value.get('comparator') or {}).get('properties')}
                    for round_, value in (('session', first), ('rollback', second))},
    'rollbackUnit': {key: (run.get('rollbackUnit') or {}).get(key) for key in ('cwd', 'dropInsSeenByUnit', 'databaseIsTheSessionClone',
                                                                              'environHasThreshold', 'execStartPre', 'analyzeVerify', 'startupBound')},
    'rollbackControllerPreflightSelections': [p.get('selected') for p in (run.get('rollbackUnit') or {}).get('controllerPreflightProcesses', [])],
    'referenceLayout': run.get('referenceLayout'), 'seals': run.get('seals'), 'journalBytes': run.get('journalBytes'),
    'unchanged': run.get('unchanged'), 'afterCleanup': run.get('afterCleanup'), 'receipts': run.get('receipts'),
    'environment': run.get('environment'), 'setup': {k: setup.get(k) for k in ('replicaState', 'chain', 'standInNode', 'shim', 'timer')},
    'standIns': ('The writer is standin_node.py at the node path, writing one record per block to the WAL its MANIFEST names; it '
                 'serves its API and /metrics on one socket, logs the writer\'s startup progress lines and its SIGTERM handler line. '
                 'Its comparator mode takes the real comparator\'s arguments and writes its complete success schema from those '
                 'records. The replica, its host-only stand-ins and the controller shim are the 26 November ones (vm_shim.py also '
                 'treats the tool\'s inspection and persistent views as views). The comparator files and the read-only addon in the '
                 'VM bundle are stand-in files, pinned and copied like the real ones but never loaded.'),
    'notShown': ('The real comparator, the real read-only Kasumi addon and Node: the VM has no Node runtime (installing one needs a '
                 'download that was not authorised), so the comparator ran as the stand-in. The writer on real blocks and the real '
                 'Kasumi store and its checkpoints (the stand-in never checkpoints, so the alignment window is not exercised). The '
                 'host-only base unit and drop-ins (the replica holds stand-ins, so a host-only production preflight that the '
                 'controller does not rewrite is not reproduced here), nginx, PrivatePIDs (systemd 257 on Pi, 255 here), and Pi '
                 'resource contention. The copy floor ran with a 4 GiB minimum (VM disk) instead of 16 GiB. The stand-in '
                 'comparator echoes the evidence entries it is given but does not read the evidence files.'),
    'productionOrRemoteHostContacted': False,
}
(OUT / 'vm-offline-evidence.json').write_text(json.dumps(evidence, indent=1, sort_keys=True) + '\n')
print(json.dumps({'allAssertionsHold': evidence['allAssertionsHold'], 'failed': [k for k, v in run['assertions'].items() if not v]}, indent=1))
