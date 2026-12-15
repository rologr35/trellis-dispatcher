import {describe, expect, it} from 'vitest';
import {type MessageConfig, messages, WAIT_KINDS} from './index';

/** The configuration a catalogue reads, in a locale. */
function config(locale: 'en' | 'es', timeZone = 'UTC', start: 'person' | 'label' = 'person'): MessageConfig {
  return {locale, timeZone, start, repository: {owner: 'owner', name: 'repo'}, labels: {run: 'autonomy-run', notReady: ['not-ready']}};
}

const es = messages(config('es'));
const en = messages(config('en'));

const URL_7 = 'https://github.com/owner/repo/issues/7';

describe('the links', () => {
  it('point to the configured repository, and a ref has none', () => {
    expect(messages({...config('en'), repository: {owner: 'acme', name: 'tool'}}).noTarget({issue: 3}, 'run-s')).toContain('https://github.com/acme/tool/issues/3');
    expect(en.noTarget({ref: 'pr#4'}, 'run-s')).toBe('pr#4 run-s: no target configured, not fired');
  });
});

describe('finish', () => {
  const report = {issue: 7, routine: 'run-m', outcome: 'pr', detail: 'PR #9', sessionUrl: 'https://claude.ai/code/s1'};

  it('es as extracted', () => {
    expect(es.finish(report)).toBe(`#7 run-m: PR abierta\nPR #9\n${URL_7}\nhttps://claude.ai/code/s1`);
    expect(es.finish({ref: 'x-1', routine: 'run-m', outcome: 'stopped'})).toBe('x-1 run-m: parada');
    expect(es.finish({routine: 'run-m', outcome: 'other'})).toBe('(sin referencia) run-m: other');
  });

  it('en', () => {
    expect(en.finish(report)).toBe(`#7 run-m: pull request opened\nPR #9\n${URL_7}\nhttps://claude.ai/code/s1`);
    expect(en.finish({issue: 7, routine: 'run-m', outcome: 'noop'})).toBe(`#7 run-m: nothing to write\n${URL_7}`);
    expect(en.finish({routine: 'run-m', outcome: 'error'})).toBe('(no reference) run-m: error');
  });

  it('ends with the text a hook adds, in both locales', () => {
    const report = {issue: 7, routine: 'run-m', outcome: 'pr', detail: 'PR #9', sessionUrl: 'https://claude.ai/code/s1'};
    expect(en.finish(report, 'Summary\n- one')).toBe(`#7 run-m: pull request opened\nPR #9\n${URL_7}\nhttps://claude.ai/code/s1\nSummary\n- one`);
    expect(es.finish(report, 'Resumen')).toBe(`#7 run-m: PR abierta\nPR #9\n${URL_7}\nhttps://claude.ai/code/s1\nResumen`);
  });
});

describe('unclosed', () => {
  const fire = {id: 1, issue: 7, routine: 'run-m', createdAt: '2026-12-07T10:20:30.000Z'};

  it('es as extracted', () => {
    expect(es.unclosed(fire, 2)).toBe(`#7 run-m: sin cierre 2 h después del arranque (2026-12-07T10:20Z)\n${URL_7}`);
  });

  it('en', () => {
    expect(en.unclosed({...fire, sessionUrl: 'https://claude.ai/code/s1'}, 2)).toBe(`#7 run-m: no close 2 h after the start (2026-12-07T10:20Z)\n${URL_7}\nhttps://claude.ai/code/s1`);
  });
});

describe('rejected', () => {
  it('es as extracted', () => {
    expect(es.rejected({issue: 7}, 'run-m', '503 busy', {minutes: 15, max: 8})).toBe(`#7 run-m: arranque rechazado (503 busy)\nReintento: el dispatcher lo reintenta solo cada 15 min, hasta 8 veces; avisa si arranca o si se agota\n${URL_7}`);
  });

  it('en', () => {
    expect(en.rejected({issue: 7}, 'run-m', '503 busy', {minutes: 15, max: 8})).toBe(`#7 run-m: start refused (503 busy)\nRetry: the dispatcher retries it every 15 min, up to 8 times; it says when it starts or gives up\n${URL_7}`);
  });
});

describe('retryAccepted', () => {
  it('es as extracted', () => {
    expect(es.retryAccepted({issue: 7, routine: 'run-m', fireText: '#7'}, 2, 'https://claude.ai/code/s1')).toBe(`#7 run-m: reintento 2 aceptado\n${URL_7}\nhttps://claude.ai/code/s1`);
  });

  it('en', () => {
    expect(en.retryAccepted({issue: 7, routine: 'run-m', fireText: '#7'}, 2, undefined)).toBe(`#7 run-m: retry 2 accepted\n${URL_7}`);
  });
});

describe('retryGivenUp', () => {
  it('es as extracted, with the run label of the configuration', () => {
    expect(es.retryGivenUp({issue: 7, routine: 'run-m', fireText: '#7'}, 'agotado')).toBe(`#7 run-m: agotado\nRelanzar a mano: quitar y reponer la etiqueta autonomy-run\n${URL_7}`);
    expect(es.retryGivenUp({ref: 'x-1', routine: 'plan', fireText: 'x-1 go'}, 'agotado')).toBe('x-1 plan: agotado\nRelanzar a mano: Run now de plan con el texto "x-1 go"');
  });

  it('en', () => {
    expect(en.retryGivenUp({issue: 7, routine: 'run-m', fireText: '#7'}, 'gave up')).toBe(`#7 run-m: gave up\nStart it by hand: take the label autonomy-run off and put it back\n${URL_7}`);
    expect(en.retryGivenUp({issue: 7, routine: 'run-m', fireText: '#7 more'}, 'gave up')).toBe(`#7 run-m: gave up\nStart it by hand: Run now of run-m with the text "#7 more"\n${URL_7}`);
  });
});

describe('unblocked', () => {
  it('es as extracted', () => {
    expect(es.unblocked({issue: 7}, 'A title', 'no class label')).toBe(`#7 desbloqueado, es tuyo: A title\nSus dependencias están cerradas; sin etiqueta porque no class label\n${URL_7}`);
  });

  it('en', () => {
    expect(en.unblocked({issue: 7}, 'A title', 'no class label')).toBe(`#7 unblocked, yours: A title\nIts dependencies are closed; no label because no class label\n${URL_7}`);
  });

  it('names a person as who starts a run, es and en', () => {
    expect(es.unblocked({issue: 7}, 'A title', es.personStarts)).toBe(`#7 desbloqueado, es tuyo: A title\nSus dependencias están cerradas; sin etiqueta porque una persona arranca cada corrida\n${URL_7}`);
    expect(en.unblocked({issue: 7}, 'A title', en.personStarts)).toBe(`#7 unblocked, yours: A title\nIts dependencies are closed; no label because a person starts every run\n${URL_7}`);
  });
});

describe('invalidToken', () => {
  it('es, without what names the consumer', () => {
    expect(es.invalidToken()).toBe('Token de GitHub del Worker inválido (401/403): deja de leer los planes, de cerrar issues y de encadenar dependencias');
  });

  it('en', () => {
    expect(en.invalidToken()).toBe('GitHub token of the Worker invalid (401/403): it stops reading plans, closing issues and chaining dependencies');
  });
});

describe('waiting', () => {
  it('es as extracted', () => {
    expect(es.waiting({issue: 7, branch: '7-x', type: 'permission_prompt', message: 'Bash rm', sessionUrl: 'https://claude.ai/code/s1'})).toBe(`⏳ Espera a una persona\n#7 permiso: Bash rm\n${URL_7}\n7-x\nhttps://claude.ai/code/s1`);
    expect(es.waiting({branch: '7-x', type: 'permission_prompt', message: 'use AskUserQuestion'})).toBe('⏳ Espera a una persona\n7-x pregunta');
  });

  it('en, and a long message cut without splitting an emoji', () => {
    expect(en.waiting({branch: '7-x', type: 'agent_needs_input', message: 'Which one?'})).toBe('⏳ Waiting for a person\n7-x question: Which one?');
    const cut = en.waiting({branch: 'b', type: 'elicitation_dialog', message: `${'a'.repeat(298)}😀tail`}).split('\n')[1];
    expect(cut).toBe(`b question: ${'a'.repeat(298)}…`);
  });

  it('knows the wait types', () => {
    expect(Object.keys(WAIT_KINDS)).toEqual(['permission_prompt', 'elicitation_dialog', 'agent_needs_input']);
  });
});

describe('noTarget', () => {
  it('es', () => {
    expect(es.noTarget({issue: 7}, 'run-m')).toBe(`#7 run-m: sin destino configurado, no se lanza\n${URL_7}`);
  });

  it('en', () => {
    expect(en.noTarget({issue: 7}, 'run-m')).toBe(`#7 run-m: no target configured, not fired\n${URL_7}`);
  });
});

describe('notRead', () => {
  it('es', () => {
    expect(es.notRead({issue: 7}, 'no github token')).toBe(`#7: no se lanza autonomy-run, no se pudo leer el plan (no github token)\n${URL_7}`);
  });

  it('en', () => {
    expect(en.notRead({issue: 7}, 'thread unreadable: 502')).toBe(`#7: autonomy-run not fired, the plan could not be read (thread unreadable: 502)\n${URL_7}`);
  });
});

describe('holdWriteFailed', () => {
  it('es', () => {
    expect(es.holdWriteFailed({issue: 7}, ['comment 500'])).toBe(`#7: la retención no se pudo escribir en GitHub (comment 500); no se lanza\n${URL_7}`);
  });

  it('en', () => {
    expect(en.holdWriteFailed({issue: 7}, ['removeLabel 500', 'comment 500'])).toBe(`#7: the hold could not be written on GitHub (removeLabel 500; comment 500); not fired\n${URL_7}`);
  });
});

describe('releaseFailed', () => {
  it('es', () => {
    expect(es.releaseFailed({issue: 7}, 'removeLabel 500')).toBe(`#7: sus dependencias cerraron, pero no se pudo mover la etiqueta de arranque (removeLabel 500); se reintenta en el próximo tick\n${URL_7}`);
  });

  it('en', () => {
    expect(en.releaseFailed({issue: 7}, 'addLabel 500')).toBe(`#7: its dependencies closed, but the run label could not be moved (addLabel 500); the next tick tries again\n${URL_7}`);
  });
});

describe('waitWithdrawn', () => {
  it('es', () => {
    expect(es.waitWithdrawn({issue: 7})).toBe(`#7: se retiró su espera de una dependencia; el dispatcher ya no lo retoma\n${URL_7}`);
  });

  it('en', () => {
    expect(en.waitWithdrawn({issue: 7})).toBe(`#7: its wait for a dependency is withdrawn; the dispatcher will not resume it\n${URL_7}`);
  });
});

describe('waitNotWithdrawn', () => {
  it('es', () => {
    expect(es.waitNotWithdrawn({issue: 7})).toBe(`#7: no se pudo registrar el retiro; su espera de una dependencia sigue en pie. Escribe de nuevo la marca de parada\n${URL_7}`);
  });

  it('en', () => {
    expect(en.waitNotWithdrawn({issue: 7})).toBe(`#7: the withdrawal could not be recorded; its wait for a dependency still stands. Write the stop mark again\n${URL_7}`);
  });
});

describe('closeFailed', () => {
  it('es', () => {
    expect(es.closeFailed(7, 9, 'close 500')).toBe(`No se pudo cerrar #7 que la PR #9 declara: close 500\n${URL_7}`);
  });

  it('en', () => {
    expect(en.closeFailed(7, 9, 'close 500')).toBe(`Could not close #7, which PR #9 declares: close 500\n${URL_7}`);
  });
});

describe('logFailed', () => {
  it('es', () => {
    expect(es.logFailed({issue: 7}, 'run-m', 'fired', 'D1 down')).toBe(`#7 run-m: no se pudo escribir el registro (fired): D1 down\n${URL_7}`);
  });

  it('en, with no routine', () => {
    expect(en.logFailed({issue: 7}, undefined, 'waiting for #3', 'D1 down')).toBe(`#7: the log row could not be written (waiting for #3): D1 down\n${URL_7}`);
  });
});

describe('sessionLine', () => {
  const at = new Date('2026-12-07T10:05:00Z');

  it('es as extracted, in the configured time zone', () => {
    expect(messages(config('es', 'Asia/Tokyo')).sessionLine('https://claude.ai/code/s1', 'run-m', at)).toBe('Sesión de Claude: https://claude.ai/code/s1 (run-m, 2026-12-07 19:05)');
  });

  it('en, in UTC', () => {
    expect(en.sessionLine('https://claude.ai/code/s1', 'run-m', at)).toBe('Claude session: https://claude.ai/code/s1 (run-m, 2026-12-07 10:05)');
  });
});

describe('dependencyWait', () => {
  it('es, one and several', () => {
    expect(es.dependencyWait(['#3'])).toBe('Esperando #3: vuelve a poner autonomy-run cuando se cierre');
    expect(es.dependencyWait(['#3', '#4'])).toBe('Esperando #3, #4: vuelve a poner autonomy-run cuando se cierren');
  });

  it('en, one and several', () => {
    expect(en.dependencyWait(['#3'])).toBe('Waiting for #3: put autonomy-run back once it closes');
    expect(en.dependencyWait(['#3', '#4'])).toBe('Waiting for #3, #4: put autonomy-run back once they close');
  });

  it('says the label comes back by itself when start is label, es and en', () => {
    expect(messages(config('es', 'UTC', 'label')).dependencyWait(['#3'])).toBe('Esperando #3: el dispatcher vuelve a poner autonomy-run cuando se cierre, o avisa si le toca a una persona');
    expect(messages(config('es', 'UTC', 'label')).dependencyWait(['#3', '#4'])).toBe('Esperando #3, #4: el dispatcher vuelve a poner autonomy-run cuando se cierren, o avisa si le toca a una persona');
    expect(messages(config('en', 'UTC', 'label')).dependencyWait(['#3'])).toBe('Waiting for #3: the dispatcher puts autonomy-run back once it closes, or alerts when a person must');
    expect(messages(config('en', 'UTC', 'label')).dependencyWait(['#3', '#4'])).toBe('Waiting for #3, #4: the dispatcher puts autonomy-run back once they close, or alerts when a person must');
  });
});

describe('gateHold', () => {
  it('es as extracted', () => {
    expect(es.gateHold(['money', ''])).toBe([
      'El dispatcher no lanza autonomy-run: el plan nombra un hard gate, que nunca corre solo.',
      '',
      '- Gates: `money`',
      '- Gates: (línea vacía)',
      '',
      'Lo hace una persona en su sesión: cada línea `Gates:` del plan y de sus enmiendas cuenta, así que una enmienda no la levanta.'
    ].join('\n'));
  });

  it('en', () => {
    expect(en.gateHold(['money'])).toBe([
      'The dispatcher does not fire autonomy-run: the plan names a hard gate, which never runs alone.',
      '',
      '- Gates: `money`',
      '',
      'A person does it in their session: every `Gates:` line of the plan and its amendments counts, so an amendment does not lift it.'
    ].join('\n'));
  });
});

describe('a gate value', () => {
  it('reads as written, in a code span', () => {
    const text = en.gateHold(['**none**', '__init__']);
    expect(text).toContain('- Gates: `**none**`');
    expect(text).toContain('- Gates: `__init__`');
  });

  it('holding a backtick, is fenced with a longer run, as CommonMark does', () => {
    const text = en.gateHold(['a `b` c', 'x``y', '`edge']);
    expect(text).toContain('- Gates: ``a `b` c``');
    expect(text).toContain('- Gates: ```x``y```');
    expect(text).toContain('- Gates: `` `edge ``');
  });
});

describe('planHold', () => {
  it('es', () => {
    expect(es.planHold()).toBe([
      'El dispatcher no lanza autonomy-run: el plan no lleva la línea `Gates:`.',
      '',
      'Una enmienda la añade, `Gates: ninguno` o los gates que toca; luego se quita `not-ready` y se pone `autonomy-run`.'
    ].join('\n'));
  });

  it('en', () => {
    expect(en.planHold()).toBe([
      'The dispatcher does not fire autonomy-run: the plan has no `Gates:` line.',
      '',
      'An amendment adds it, `Gates: none` or the gates it touches; then `not-ready` comes off and `autonomy-run` goes on.'
    ].join('\n'));
  });
});

describe('withdrawn', () => {
  it('es as extracted', () => {
    expect(es.withdrawn).toBe('mandato retirado: la corrida se detendrá en su siguiente comprobación; si aun así abre una PR, se cierra sin mezclar');
  });

  it('en', () => {
    expect(en.withdrawn).toBe('mandate withdrawn: the run stops at its next check; if it still opens a pull request, it is closed without merging');
  });
});

describe('autoMerged', () => {
  const PULL_20 = 'https://github.com/owner/repo/pull/20';

  it('es', () => {
    expect(es.autoMerged(20, 7, 'feat: x')).toBe(`PR #20 mezclada por el dispatcher: feat: x\nEntrega #7\n${PULL_20}`);
  });

  it('en', () => {
    expect(en.autoMerged(20, 7, 'feat: x')).toBe(`PR #20 merged by the dispatcher: feat: x\nDelivers #7\n${PULL_20}`);
  });
});

describe('mergeLookupsFull', () => {
  it('es', () => {
    expect(es.mergeLookupsFull(20)).toBe('20 PRs ya intentadas por el dispatcher ocupan cada tick: las que siguen no se leen. Ciérralas o haz push a ellas');
  });

  it('en', () => {
    expect(en.mergeLookupsFull(20)).toBe('20 pull requests the dispatcher already tried fill every tick: the ones after them are not read. Close them or push to them');
  });
});

describe('mergeFailed', () => {
  const PULL_20 = 'https://github.com/owner/repo/pull/20';

  it('es', () => {
    expect(es.mergeFailed(20, 7, 'feat: x', '405 not mergeable')).toBe(`PR #20 sin mezclar (405 not mergeable): feat: x\nEntrega #7\nLa mezcla una persona, o un push la intenta de nuevo\n${PULL_20}`);
  });

  it('en', () => {
    expect(en.mergeFailed(20, 7, 'feat: x', '405 not mergeable')).toBe(`PR #20 not merged (405 not mergeable): feat: x\nDelivers #7\nA person merges it, or a push tries again\n${PULL_20}`);
  });
});

describe('quotaHold', () => {
  it('es', () => {
    expect(es.quotaHold(3, 5)).toBe('El dispatcher no lanza autonomy-run: se agotó la cuota de 3 arranques en 5 h. Vuelve a poner autonomy-run cuando la ventana se libere.');
  });

  it('en', () => {
    expect(en.quotaHold(3, 5)).toBe('The dispatcher does not fire autonomy-run: the quota of 3 fires in 5 h is spent. Put autonomy-run back once the window frees.');
  });
});

describe('quotaUnreadable', () => {
  it('es', () => {
    expect(es.quotaUnreadable()).toBe('Hay cuota configurada, pero el registro no sabe contar arranques (su store no tiene countFires): no se lanza autonomy-run y la cadena no avanza');
  });

  it('en', () => {
    expect(en.quotaUnreadable()).toBe('A quota is configured, but the log cannot count fires (its store has no countFires): autonomy-run fires nothing and the chain does not move');
  });
});

describe('chainFailed', () => {
  it('es', () => {
    expect(es.chainFailed({issue: 7}, 'addLabel 500 busy')).toBe(`#7: la cadena no pudo poner autonomy-run (addLabel 500 busy); sigue en la cola y se reintenta al terminar una corrida o en el próximo tick\n${URL_7}`);
  });

  it('en', () => {
    expect(en.chainFailed({issue: 7}, 'addLabel 500 busy')).toBe(`#7: the chain could not put autonomy-run on (addLabel 500 busy); it stays queued, and the next run end or tick tries again\n${URL_7}`);
  });
});

describe('chainStartFailed', () => {
  it('es', () => {
    expect(es.chainStartFailed({issue: 7}, 'removeAssignees 500 busy')).toBe(`#7: la cadena no pudo arrancarlo (removeAssignees 500 busy); queda como estaba y se reintenta al terminar una corrida o en el próximo tick\n${URL_7}`);
  });

  it('en', () => {
    expect(en.chainStartFailed({issue: 7}, 'removeAssignees 500 busy')).toBe(`#7: the chain could not start it (removeAssignees 500 busy); it stays as it was, and the next run end or tick tries again\n${URL_7}`);
  });
});
