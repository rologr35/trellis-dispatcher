import type {Words} from './index';

/**
 * The words of the core in Spanish: the texts of the extracted Worker, so a consumer on `es` logs
 * and alerts the same strings it did, except where they named something of that consumer.
 */
export const es: Words = {
  noReference: '(sin referencia)',
  outcomes: {
    pr: 'PR abierta',
    planned: 'plan escrito',
    amended: 'enmienda escrita',
    noop: 'nada que escribir',
    stopped: 'parada',
    error: 'error'
  },
  unclosed: (hours, at) => `sin cierre ${hours} h después del arranque (${at}Z)`,
  rejected: detail => `arranque rechazado (${detail})`,
  retryPolicy: (minutes, max) => `Reintento: el dispatcher lo reintenta solo cada ${minutes} min, hasta ${max} veces; avisa si arranca o si se agota`,
  retryAccepted: attempt => `reintento ${attempt} aceptado`,
  relabelByHand: run => `Relanzar a mano: quitar y reponer la etiqueta ${run}`,
  runNowByHand: (routine, text) => `Relanzar a mano: Run now de ${routine} con el texto "${text}"`,
  unblocked: title => `desbloqueado, es tuyo: ${title}`,
  unblockedReason: reason => `Sus dependencias están cerradas; sin etiqueta porque ${reason}`,
  invalidToken: 'Token de GitHub del Worker inválido (401/403): deja de leer los planes, de cerrar issues y de encadenar dependencias',
  waitingHeader: '⏳ Espera a una persona',
  waitKinds: {permission: 'permiso', question: 'pregunta'},
  noTarget: 'sin destino configurado, no se lanza',
  notRead: (run, reason) => `no se lanza ${run}, no se pudo leer el plan (${reason})`,
  holdWriteFailed: failures => `la retención no se pudo escribir en GitHub (${failures}); no se lanza`,
  releaseFailed: failure => `sus dependencias cerraron, pero no se pudo mover la etiqueta de arranque (${failure}); se reintenta en el próximo tick`,
  closeFailed: (issue, pull, error) => `No se pudo cerrar #${issue} que la PR #${pull} declara: ${error}`,
  logFailed: (outcome, error) => `no se pudo escribir el registro (${outcome}): ${error}`,
  sessionLine: (url, routine, at) => `Sesión de Claude: ${url} (${routine}, ${at})`,
  dependencyWait: (named, run, several) => `Esperando ${named}: vuelve a poner ${run} cuando ${several ? 'se cierren' : 'se cierre'}`,
  dependencyWaitByItself: (named, run, several) => `Esperando ${named}: el dispatcher vuelve a poner ${run} cuando ${several ? 'se cierren' : 'se cierre'}, o avisa si le toca a una persona`,
  gateHold: run => `El dispatcher no lanza ${run}: el plan nombra un hard gate, que nunca corre solo.`,
  emptyLine: '(línea vacía)',
  gateHoldNext: 'Lo hace una persona en su sesión: cada línea `Gates:` del plan y de sus enmiendas cuenta, así que una enmienda no la levanta.',
  planHold: run => `El dispatcher no lanza ${run}: el plan no lleva la línea \`Gates:\`.`,
  planHoldNext: (run, notReady) => `Una enmienda la añade, \`Gates: ninguno\` o los gates que toca; luego se quita \`${notReady}\` y se pone \`${run}\`.`,
  waitWithdrawn: 'se retiró su espera de una dependencia; el dispatcher ya no lo retoma',
  waitNotWithdrawn: 'no se pudo registrar el retiro; su espera de una dependencia sigue en pie. Escribe de nuevo la marca de parada',
  withdrawn: 'mandato retirado: la corrida se detendrá en su siguiente comprobación; si aun así abre una PR, se cierra sin mezclar',
  personStarts: 'una persona arranca cada corrida',
  autoMerged: (pull, title) => `PR #${pull} mezclada por el dispatcher: ${title}`,
  mergeFailed: (pull, reason, title) => `PR #${pull} sin mezclar (${reason}): ${title}`,
  mergeLookupsFull: tried => `${tried} PRs ya intentadas por el dispatcher ocupan cada tick: las que siguen no se leen. Ciérralas o haz push a ellas`,
  delivers: issue => `Entrega #${issue}`,
  mergeByHand: 'La mezcla una persona, o un push la intenta de nuevo',
  quotaHold: (run, fires, hours) => `El dispatcher no lanza ${run}: se agotó la cuota de ${fires} arranques en ${hours} h. Vuelve a poner ${run} cuando la ventana se libere.`,
  quotaUnreadable: run => `Hay cuota configurada, pero el registro no sabe contar arranques (su store no tiene countFires): no se lanza ${run} y la cadena no avanza`,
  chainFailed: (run, failure) => `la cadena no pudo poner ${run} (${failure}); sigue en la cola y se reintenta al terminar una corrida o en el próximo tick`,
  chainStartFailed: failure => `la cadena no pudo arrancarlo (${failure}); queda como estaba y se reintenta al terminar una corrida o en el próximo tick`
};
