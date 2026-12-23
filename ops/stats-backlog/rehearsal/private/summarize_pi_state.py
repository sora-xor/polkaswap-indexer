"""Summarize the 28 November disposable-VM evidence (runs on the workstation, over the reports copied out of the VM).

usage: summarize_pi_state.py <evidence directory> <production evidence: steps123.out>

The evidence directory holds the VM's reports as copied: vm-pi-state-*.json (vm_pi_state.py), vm-rehearse-*.json
(rehearse.py), vm-offline-setup.json and vm-offline-run.json (vm_offline.py), vm-pi-state-prep.json and
vm-pi-state-manifest.json (prep_pi_state.py). It writes vm-pi-state-evidence.json beside them: each step's result
against what Pi reported, every substitution, and what the VM does not show.
"""
import json
import re
import sys
from pathlib import Path

DIR, STEPS = Path(sys.argv[1]), Path(sys.argv[2])
load = lambda name: json.loads((DIR / name).read_text())
# Pi's own stage output (§7 step 2) and its rerun, from steps123.out.
blocks = re.findall(r'\{\n  "stage".*?\n\}', STEPS.read_text(), re.S)
pi_stage, pi_rerun = (json.loads(block) for block in blocks[:2])
KEYS = ('runtimeSha256', 'dropSha256', 'checksumsSha256', 'releaseFiles', 'replaced', 'dependencies', 'evidence', 'controllerHostSha256',
        'parent', 'stage', 'systemdTouched', 'writerTouched')
stage, rerun = load('vm-rehearse-stage.json'), load('vm-rehearse-stage_rerun.json')
lay, nine, activated = load('vm-pi-state-lay.json'), load('vm-pi-state-nine.json'), load('vm-pi-state-nine_activated.json')
baseline, activate = load('vm-rehearse-baseline.json'), load('vm-rehearse-activate.json')
layer, controller, again = load('vm-rehearse-rollback_layer.json'), load('vm-rehearse-rollback_controller.json'), load('vm-rehearse-reupgrade.json')
setup, run, manifest, prep = load('vm-offline-setup.json'), load('vm-offline-run.json'), load('vm-pi-state-manifest.json'), load('vm-pi-state-prep.json')
steps = run['steps']
summary = {
    'schema': 'pi-stats-backlog-vm-pi-state-evidence-v1',
    'prep': {k: prep[k] for k in ('checkoutHead', 'checkoutUncommitted', 'tool', 'addon', 'inventories', 'piState')},
    'environment': run.get('environment'),
    'lay': {'before': lay['before'], 'removedStage': lay['removedStage'], 'allLaidAsRecorded': lay['allLaidAsRecorded'], 'stopped': lay['stopped'],
            'replacedFiles': len(lay['replacedFiles']), 'laid': {k: len(v) for k, v in lay['laid'].items()}, 'runtime141Link': lay['runtime141Link'],
            'archivedBackups': lay.get('archivedBackups')},
    'stage': {'created': stage['stage']['created'], 'equalsPi': {k: stage['stage'][k] == pi_stage[k] for k in KEYS},
              'piCreated': pi_stage['created']},
    'a_stageRerun': {'created': rerun['stage']['created'], 'equalsPiRerun': {k: rerun['stage'][k] == pi_rerun[k] for k in KEYS},
                     'piCreated': pi_rerun['created']},
    'baseline': {'selected': baseline['selected'], 'controller': baseline['controller'], 'exactPins': baseline['exactPins'],
                 'standInPins': baseline['standInPins']},
    'ninePreflights': {'note': 'direct execution as the service user (runuser), outside any unit; systemd\'s own runs are in d_setup and d_rehearsal',
                       'bridgeSelection': {'verdicts': nine['verdicts'],
                                           'substituted': {e['program']: sorted({s['path'] for s in e['substituted']}) for e in nine['records']}},
                       'activated': {'verdicts': activated['verdicts']}},
    'b_activation': {'selected': activate['selected'], 'sha256sumPreStarts': activate['sha256sumPreStarts'], 'systemdAnalyze': activate['systemdAnalyze'],
                     'processEnvironment': activate['processEnvironment']},
    'b_layerRollback': {'selected': layer['selected'], 'unitEqualsBaseline': layer['unitEqualsBaseline'],
                        'unitFilesEqualBaseline': layer['unitFilesEqualBaseline']},
    'c_controllerRollback': {k: controller.get(k) for k in ('installed', 'retained', 'selected', 'controllerIsThePrevious', 'unitEqualsBaseline',
                                                             'unitFilesEqualBaseline', 'stageRetained')},
    'c_reupgrade': {k: again.get(k) for k in ('first', 'staleBackupIsTheInstalledRelease', 'movedAside', 'second', 'controllerIsTheUpgrade',
                                               'selected', 'unitEqualsBaseline', 'unitFilesEqualBaseline', 'retainedNow')},
    'd_setup': {'livePreflights': [(e['argv'].split(' ')[-1], e['status']) for e in setup['liveExecStartPre']], 'replicaState': setup['replicaState']},
    'd_rehearsal': {'assertions': run['assertions'], 'allAssertionsHold': all(run['assertions'].values()),
                    'steps': {name: {'exit': step['exit'], 'error': step['error']} for name, step in steps.items()},
                    'checkProductionPreflights': run.get('checkProductionPreflights'), 'startAdmitted': run.get('startAdmitted'),
                    'rollbackAdmitted': run.get('rollbackAdmitted'), 'privateNine': run.get('privateNine'), 'rollbackNine': run.get('rollbackNine'),
                    'toolDigests': run['toolDigests'], 'vmToolDiff': run['vmToolDiff'], 'liveEvidenceEnv': sorted(run.get('liveEvidenceEnv', {})),
                    'unchanged': run.get('unchanged'), 'journalBytes': run.get('journalBytes')},
    'substitutions': {
        'vmTool': 'only the seven comparator placeholder lines (stand-in comparator files), the staged release stand-in rule for the eight '
                  'inherited dist/tests modules, and the 4 GiB copy floor; PRIVATE_SAFE_PRODUCTION and the addon pin are as committed',
        'programDigests': [{'path': v['path'], 'standIn': k, 'production': v['production']} for k, v in manifest['substitutedFiles'].items()],
        'programs': {program: {'sha256': entry['sha256'], 'inputs': sorted(v['path'] for v in entry['inputs'].values())}
                     for program, entry in manifest['programSubstitutions']['programs'].items()},
        'controllerShim': 'host-only pins skipped and counted, the eight inherited checks of zz-113 and earlier stubbed, the stand-in live recovery '
                          'policy and campaign pin; applied to the installed release and to the releases install.py prepares or retains beside it',
        'standInFiles': sorted(p for p, m in manifest['files'].items() if m['kind'] in ('stand-in', 'substituted')),
        'generatedFiles': sorted(p for p, m in manifest['files'].items() if m['kind'] == 'generated'),
        'exactFiles': sorted(p for p, m in manifest['files'].items() if m['kind'] == 'exact'),
    },
    'comparator': 'the recorded stand-in (standin_node.py comparator mode): the VM has no Node runtime, and installing one needs a download '
                  'the owner has not approved; the real addon is copied and pinned, never loaded',
}
# One run, and every required comparison: refused rather than summarized otherwise.
bindings = {name: report.get('binding') for name, report in (('lay', lay), ('nine', nine), ('nineActivated', activated), ('baseline', baseline),
             ('stage', stage), ('stageRerun', rerun), ('activate', activate), ('rollbackLayer', layer), ('rollbackController', controller),
             ('reupgrade', again), ('run', run))}
required = {
    'oneRun': run['prep']['checkoutHead'] == prep['checkoutHead'] and len({json.dumps(b, sort_keys=True) for b in bindings.values()}) == 1 and
              all(b and b.get('run') and b.get('prep') for b in bindings.values()),
    'reupgradeRefusedThenRetried': again.get('first') == {'refused': 'unexpected controller backup'} and again.get('second') == 'upgraded',
    'stageEqualsPi': all(summary['stage']['equalsPi'].values()) and summary['stage']['created'] == pi_stage['created'],
    'rerunEqualsPi': all(summary['a_stageRerun']['equalsPiRerun'].values()) and summary['a_stageRerun']['created'] == pi_rerun['created'] == 0,
    'nine': all(nine['verdicts'].values()) and all(activated['verdicts'].values()),
    'layerRollback': summary['b_layerRollback']['unitFilesEqualBaseline'] is True,
    'controllerRollbackAndReupgrade': controller.get('controllerIsThePrevious') is True and again.get('controllerIsTheUpgrade') is True,
    'rehearsal': summary['d_rehearsal']['allAssertionsHold'],
}
summary['required'] = required
if not all(required.values()):
    raise SystemExit('the evidence does not hold: ' + json.dumps(required))
(DIR / 'vm-pi-state-evidence.json').write_text(json.dumps(summary, indent=1, sort_keys=True) + '\n')
print(json.dumps({k: summary[k] for k in ('stage', 'a_stageRerun', 'b_layerRollback', 'c_controllerRollback')}, indent=1))
print('assertions', sum(run['assertions'].values()), '/', len(run['assertions']))
