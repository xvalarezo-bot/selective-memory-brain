// The server answers in English. In Spanish the app puts the reasons a person
// meets in the web app into Spanish here, and for anything it doesn't know it
// says in Spanish what happened and quotes the server's English words, so the
// reason is never lost and never shown bare in the wrong language.
import type { Lang } from "./i18n";

const SUBJECT: Record<string, string> = {
  "a step": "un paso", "a title": "un título", "a goal": "una meta", "a note": "una nota", "a blocker": "un bloqueo",
  "a decision": "una decisión", "an outcome": "un resultado", "the next step": "el siguiente paso", "a to-do": "un pendiente",
  "a topic": "un tema", "a name": "un nombre", "a summary": "un resumen",
};
const subject = (what: string) => SUBJECT[what.trim().toLowerCase()] ?? `"${what}"`;

type Rule = [RegExp, (m: RegExpMatchArray) => string];

/** Exact reasons first, then shapes with numbers or names in them. */
const ES: Rule[] = [
  [/^memory is paused by its owner\b/i, () => "La memoria está en pausa, así que no se hizo ningún cambio. Reanúdala en Privacidad y datos."],
  [/^Memory is paused\.?$/i, () => "La memoria está en pausa, así que no se hizo ningún cambio. Reanúdala en Privacidad y datos."],
  [/^this brain holds at most (\d+) active memories/i, m => `Tu cerebro guarda como máximo ${m[1]} recuerdos activos. Archiva algunos primero (los que esperan revisión también cuentan).`],
  [/^this brain was full, so the restore stopped at piece (\d+)/i, m => `Tu cerebro se llenó, así que la restauración se detuvo en la parte ${m[1]}. Archiva algunos recuerdos y luego importa el mismo archivo otra vez para continuar.`],
  [/^this brain holds at most (\d+) open to-dos/i, m => `Tu lista guarda como máximo ${m[1]} pendientes abiertos. Completa algunos primero.`],
  [/^this brain holds at most (\d+) active projects/i, m => `Puedes tener como máximo ${m[1]} proyectos activos. Cierra uno primero.`],
  [/^this brain holds at most (\d+) links/i, m => `Tu cerebro guarda como máximo ${m[1]} vínculos. Quita algunos primero.`],
  [/^a memory holds at most (\d+) links/i, m => `Un recuerdo tiene como máximo ${m[1]} vínculos. Quita algunos primero.`],
  [/^a board holds at most (\d+) steps/i, m => `Un tablero tiene como máximo ${m[1]} pasos. Cierra este proyecto y abre uno nuevo para lo que falta.`],
  [/^a board holds at most (\d+) blockers/i, m => `Un tablero tiene como máximo ${m[1]} bloqueos a la vez. Quita uno primero.`],
  [/^a board holds at most (\d+) decisions/i, m => `Un tablero tiene como máximo ${m[1]} decisiones. Cierra este proyecto y abre uno nuevo.`],
  [/^this project's log is full \((\d+) entries\)/i, m => `El registro de este proyecto está lleno (${m[1]} entradas). Ciérralo y abre uno nuevo.`],
  [/^your plan couldn't be checked just now/i, () => "No se pudo comprobar tu plan, así que no se guardó nada. Inténtalo de nuevo en un momento."],
  [/^Payments couldn't be reached just now/i, () => "No se pudo llegar al servicio de pagos, así que no se cambió nada. Inténtalo de nuevo en un momento."],
  [/^There is no plan to buy here right now/i, () => "Aquí no hay ningún plan a la venta ahora mismo."],
  [/^This account already has a plan/i, () => "Esta cuenta ya tiene un plan. Recarga la página para verlo."],
  [/^This account stays free/i, () => "Esta cuenta es gratis para siempre, con el límite completo. No hay nada que comprar."],
  [/^The price changed since this page was opened/i, () => "El precio cambió desde que se abrió esta página. Recárgala para verlo."],
  [/^A payment page is already being opened/i, () => "Ya se está abriendo una página de pago para esta cuenta. Espera un momento e inténtalo de nuevo."],
  [/^This page shows another account/i, () => "Esta página muestra otra cuenta. Recárgala e inténtalo de nuevo."],
  [/^There are no payments on this account/i, () => "Esta cuenta no tiene pagos."],
  [/^We couldn't make sure that nothing more will be charged/i, () => "No pudimos asegurarnos de que no se te cobre nada más, así que tu cuenta no se borró. Inténtalo de nuevo en unos minutos, o escríbenos."],
  [/^Your plan has ended and nothing more will be charged/i, () => "Tu plan terminó y no se te cobrará nada más, pero tu cuenta no se pudo borrar. Inténtalo de nuevo en un momento."],
  [/^there is no step (\d+) on this board/i, m => `Este tablero no tiene un paso ${m[1]}. Puede que otra app lo haya cambiado: recarga la página.`],
  [/^nothing was approved: step (\d+) of "(.*)" was changed again after a change you picked was sent/is, m => `No se aprobó nada: el paso ${m[1]} de "${m[2]}" volvió a cambiar después de que se envió un cambio que elegiste. Recházalo y luego aprueba el resto.`],
  [/^step (\d+) was changed somewhere else since you saw it/i, m => `El paso ${m[1]} cambió en otro sitio desde que lo viste, así que no se cambió nada. Recarga la página y míralo de nuevo.`],
  [/^there is no blocker (\d+) on this board/i, m => `Este tablero no tiene un bloqueo ${m[1]}. Puede que otra app lo haya cambiado: recarga la página.`],
  [/^that project is closed\b/i, () => "Ese proyecto está cerrado. Su tablero se borró al cerrarlo."],
  [/^that project is being closed\b/i, () => "Ese proyecto se está cerrando ahora mismo. Inténtalo de nuevo en un minuto."],
  [/^that project waits for the owner's review/i, () => "Ese proyecto espera tu revisión. Apruébalo en Revisar primero."],
  [/^(that project changed while closing it|the board kept changing while saving)/i, () => "El tablero cambió mientras se guardaba. Inténtalo de nuevo."],
  [/^this change no longer fits the board/i, () => "Este cambio ya no encaja con el tablero tal como está. Recházalo en su lugar."],
  [/^accept the terms and the privacy policy in the web app first/i, () => "Primero acepta los Términos y la Política de privacidad. Recarga la página para verlos."],
  [/^this was accepted for another account/i, () => "Esto se aceptó para otra cuenta, así que no se guardó. Recarga la página."],
  [/^accept the current (Terms|Privacy Policy)/i, () => "Los Términos o la Política de privacidad cambiaron. Recarga la página y léelos de nuevo."],
  [/^no project with that id/i, () => "Ese proyecto ya no existe. Puede que se haya cerrado o eliminado."],
  [/^no to-do with that id/i, () => "Ese pendiente ya no existe."],
  [/^(no (active )?memory with that id|memory not found)/i, () => "Ese recuerdo ya no existe o se archivó."],
  [/^no (change|memory|project|to-do) waiting for review with that id/i, () => "Eso ya no espera revisión. Puede que ya se haya decidido."],
  [/^(room not found|no live room with that id)/i, () => "Esa reunión ya no existe."],
  [/^this room is (already )?closed/i, () => "Esta reunión está cerrada."],
  [/^not found$/i, () => "No se encontró."],
  [/^that (memory|to-do) changed (a moment ago|while [a-z ]+it)/i, () => "Cambió hace un momento. Recarga e inténtalo de nuevo."],
  [/^that memory was merged into or replaced by another one/i, () => "Ese recuerdo se fusionó con otro o fue reemplazado hace un momento, así que no se guardó nada. Edita el otro."],
  [/^you already have a memory with this summary/i, () => "Ya tienes un recuerdo con este resumen, y guardar lo cambiaría. Míralo primero."],
  [/^another active memory already has this summary/i, () => "Otro recuerdo activo ya tiene este resumen. Escribe uno distinto."],
  [/^more than (\d+) memories that correct each other would wait for review/i, m => `Más de ${m[1]} recuerdos que se corrigen entre sí esperarían revisión, así que no se guardó nada. Aprueba o rechaza algunos en Revisar primero.`],
  [/^another memory already has this summary(: ".*")?\. One of the two waits/is, m => `Otro recuerdo ya tiene este resumen${m[1] ?? ""}. Uno de los dos espera en Revisar: escribe un resumen distinto, o aprueba o rechaza primero el que espera.`],
  [/^(summary is required|every memory needs a summary)/i, () => "El resumen es obligatorio."],
  [/^summary (must be 1 to 500 characters|is longer than 500 characters)/i, () => "El resumen tiene de 1 a 500 caracteres. Pon el detalle en el cuerpo."],
  [/^body is longer than 20000 characters/i, () => "El cuerpo tiene como máximo 20000 caracteres."],
  [/^each cue must be 200 characters or fewer/i, () => "Cada pista tiene como máximo 200 caracteres."],
  [/^(a memory needs 1 to|at most) (\d+) cues/i, m => `Un recuerdo lleva de 1 a ${m[2]} pistas.`],
  [/^the summary is always a cue too, and it is only common words/i, () => "El resumen también sirve de pista y solo tiene palabras comunes. Di de qué trata el recuerdo."],
  [/^restore the memory first, then edit it/i, () => "Restaura el recuerdo primero y luego edítalo."],
  [/^this memory waits for review/i, () => "Este recuerdo espera revisión: apruébalo o recházalo."],
  [/^a to-do needs some text/i, () => "Un pendiente necesita texto."],
  [/^a to-do is at most (\d+) characters/i, m => `Un pendiente tiene como máximo ${m[1]} caracteres.`],
  [/^due must be a calendar day/i, () => "La fecha límite debe ser un día del calendario."],
  [/^that to-do waits for the owner's review/i, () => "Ese pendiente espera tu revisión. Apruébalo en Revisar primero."],
  [/^topic must be 1 to 200 characters/i, () => "El tema tiene de 1 a 200 caracteres."],
  [/^Meeting topic required/i, () => "La reunión necesita un tema."],
  [/^not ready to close:/i, () => "Todavía no se puede cerrar: cada participante tiene que decir \"Ready: yes\" en su último turno."],
  [/^(.+?) is at most (\d+) characters$/i, m => `${capital(subject(m[1]))} tiene como máximo ${m[2]} caracteres.`],
  [/^(.+?) is required$/i, m => `${capital(subject(m[1]))} es obligatorio.`],
  [/^(step|blocker) must be a whole number/i, m => `El número de ${m[1] === "step" ? "paso" : "bloqueo"} debe ser un número entero del tablero, como 2.`],
  [/^give at least one cue for the closing summary/i, () => "Da al menos una pista para el recuerdo de resumen (de 2 a 6 funcionan mejor)."],
  [/^give at most 12 cues/i, () => "Da como máximo 12 pistas."],
  [/^You can only share with a friend/i, () => "Solo puedes compartir con un amigo. Agrégalo como amigo primero."],
  [/^You're no longer friends, so the share was dropped/i, () => "Ya no son amigos, así que lo compartido se descartó."],
  [/^That memory is already waiting with this friend/i, () => "Ese recuerdo ya espera con este amigo."],
  [/^That library request isn't waiting any more/i, () => "Esa solicitud de leer tu biblioteca ya no está esperando. Puede que haya vencido o que ya la hayas respondido."],
  [/^That app is no longer connected/i, () => "Esa app ya no está conectada, así que su solicitud de leer tu biblioteca ya no vale."],
  [/^That request isn't waiting( for your approval)? any more/i, () => "Esa solicitud ya no está esperando. Puede que haya vencido."],
  [/^That's your own code/i, () => "Ese es tu propio código. Muéstraselo a un amigo para que lo escanee."],
  [/^That's you\.?$/i, () => "Ese eres tú."],
  [/^This code doesn't work/i, () => "Este código no funciona. Pídele uno nuevo a tu amigo."],
  [/^no friend with that username/i, () => "No tienes un amigo con ese nombre de usuario."],
  [/^Pick a username first/i, () => "Elige un nombre de usuario primero, en la pantalla de Amigos. Así te encuentran tus amigos."],
  [/^That username, or one that looks like it, is taken/i, () => "Ese nombre de usuario, o uno que se le parece, ya está en uso. Prueba otro."],
  [/^That username contains a word that's kept back/i, () => "Ese nombre de usuario tiene una palabra reservada, como el nombre de una app. Prueba otro."],
  [/^A username is 3 to 20 characters/i, () => "Un nombre de usuario tiene de 3 a 20 caracteres: letras minúsculas, números y guion bajo, y empieza con una letra."],
  [/^You can change your username once every (\d+) days\. You can change it again after (\d{4}-\d{2}-\d{2})/i, m => `Puedes cambiar tu nombre de usuario una vez cada ${m[1]} días. Podrás cambiarlo de nuevo después del ${m[2]}.`],
  [/^You've made (\d+) codes today/i, m => `Hoy ya hiciste ${m[1]} códigos. Inténtalo mañana.`],
  [/^You've shared (\d+) memories today/i, m => `Hoy ya compartiste ${m[1]} recuerdos. Inténtalo mañana.`],
  [/^You've used today's (\d+) friend requests and codes/i, m => `Hoy ya usaste tus ${m[1]} solicitudes y códigos de amistad. Inténtalo mañana.`],
  [/^You have (\d+) friend requests waiting/i, m => `Tienes ${m[1]} solicitudes de amistad esperando. Cancela algunas o espera respuestas.`],
  [/^(\d+) of your shares are waiting/i, m => `${m[1]} de tus recuerdos compartidos están esperando. Retira algunos o espera respuestas.`],
  [/^Confirm it's you/i, () => "Confirma que eres tú: escribe tu contraseña o vuelve a iniciar sesión, y luego inténtalo otra vez."],
  [/^You already have (\d+) tokens/i, m => `Ya tienes ${m[1]} tokens. Revoca uno que ya no uses primero.`],
  [/^You already have a token named "(.+)"/i, m => `Ya tienes un token llamado "${m[1]}". Elige otro nombre o revoca ese primero.`],
  [/^give the token a name/i, () => "Ponle un nombre al token, como Claude."],
  [/^this upload is larger than 10 MB/i, () => "Este archivo pesa más de 10 MB, así que no se guardó nada."],
  [/^(this account is sending too much at once|the server is busy with other large requests)/i, () => "Hay demasiado en curso ahora mismo, así que no se guardó nada. Inténtalo de nuevo en unos segundos."],
  [/^the file holds no memories/i, () => "El archivo no tiene recuerdos."],
  [/^too many imports this hour; try again in (\d+) seconds/i, m => `Demasiadas importaciones en esta hora. Inténtalo de nuevo en ${m[1]} segundos.`],
  [/^Open to-dos changed\. Refresh and try again/i, () => "Los pendientes abiertos cambiaron. Recarga e inténtalo de nuevo."],
  [/^An item is no longer waiting for review/i, () => "Algo ya no espera revisión. Recarga e inténtalo de nuevo."],
  [/^Review the selection individually or refresh/i, () => "Revisa la selección uno por uno, o recarga e inténtalo de nuevo."],
  [/^Choose a decision and 1 to (\d+) review items/i, m => `Elige una decisión y de 1 a ${m[1]} elementos para revisar.`],
  [/^that memory was reviewed a moment ago/i, () => "Ese recuerdo se revisó hace un momento. Recarga la página."],
  [/^note must be 1 to (\d+) characters/i, m => `La nota tiene de 1 a ${m[1]} caracteres.`],
  [/^(This share can't be undone any more|No accepted share with that id that can still be undone): undo works (?:for|within) (\d+) days/i, m => `Esto ya no se puede deshacer: solo funciona durante ${m[2]} días después de aceptarlo, mientras el recuerdo siga activo, sin cambios, sin aprobar y sin vínculos.`],
  [/^That share isn't waiting/i, () => "Eso compartido ya no está esperando. Puede que haya vencido."],
  [/^the room is full/i, () => "La reunión está llena. Ciérrala con un resumen y abre una nueva."],
  [/^this room changed while saving the summary/i, () => "La reunión cambió mientras se guardaba el resumen, así que no se cerró. Léela de nuevo y luego ciérrala."],
  [/^this room is being closed right now/i, () => "Esta reunión se está cerrando ahora mismo, o cambió. Vuelve a mirarla en un minuto."],
  [/^waiting for chair approval/i, () => "Espera tu aprobación como presidente: elige Permitir que cierren."],
  [/^import at most (\d+) memories at a time/i, m => `Importa como máximo ${m[1]} recuerdos a la vez.`],
  [/^this piece was sent before with other content/i, () => "Esta parte ya se envió con otro contenido. Empieza la restauración de nuevo desde el archivo."],
  [/^no restore with that id/i, () => "Esa restauración ya no existe; puede que haya vencido. Empiézala de nuevo."],
  [/^this was answered or opened somewhere else/i, () => "Esto se respondió o se abrió en otro sitio después de que la página lo mostrara, así que este sí no se guardó."],
  [/^(internal error|server_error)$/i, () => "El servidor tuvo un problema. No se cambió nada. Inténtalo de nuevo."],
  [/^invalid JSON$/i, () => "El servidor no pudo leer lo que se envió. Recarga la página e inténtalo de nuevo."],
  [/^request failed \((\d+)\)$/i, m => `El servidor no aceptó la solicitud (${m[1]}). Inténtalo de nuevo.`],
];

function capital(s: string) { return s.charAt(0).toUpperCase() + s.slice(1); }

/** Whether a server's reason is something a person can read: at least two plain
 *  words, no bracket that JSON or markup would bring, and no bare code ("too_many_requests", "HTTP 403"). */
export function readable(message: unknown): message is string {
  if (typeof message !== "string" || /[{}[\]<>]/.test(message)) return false;
  try { JSON.parse(message); return false; } catch { /* not JSON, as it should be */ }
  return message.split(/\s+/).filter(w => /^["'“(¿¡]*\p{L}[\p{L}\p{M}'’-]*["'”).,:;!?]*$/u.test(w)).length > 1;
}

/** What a person sees for an error the server wrote, in their language. */
export function serverError(message: string, status: number, lang: Lang): string {
  if (lang !== "es") return message;
  const text = message.trim();
  for (const [re, say] of ES) { const m = text.match(re); if (m) return say(m); }
  const lead = status === 404 ? "No se encontró." : status === 409 ? "Algo cambió mientras tanto, así que no se guardó."
    : status === 423 ? "La memoria está en pausa." : status === 429 ? "Demasiados intentos seguidos. Espera un momento."
    : status >= 500 ? "El servidor tuvo un problema." : "El servidor no aceptó el cambio.";
  return `${lead} Su respuesta, en inglés: "${text}"`;
}
