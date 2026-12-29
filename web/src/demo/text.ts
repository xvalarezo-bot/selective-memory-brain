// Every word of the demo, in English and Spanish. The person, the memories and
// the replies are made up.
import type { AppName } from "./core.js";

export type DemoLang = "en" | "es";
interface Question { ask: string; needs: string[]; knows: string; blank: string }
interface Words {
  page: Record<"docTitle" | "title" | "lead" | "signUp" | "pick" | "chat" | "log" | "send" | "message" | "placeholder" | "brain" | "saved" | "reset"
    | "sleepTitle" | "sleep" | "realTitle" | "real1" | "real2" | "real3" | "differTitle" | "differ1" | "differ2" | "differ3"
    | "ctaTitle" | "cta" | "ctaButton" | "ctaWhere" | "independent", string>;
  same: (on: boolean) => string;
  hello: (app: string) => string; got: string; fits: string; unknown: string;
  savedCues: (cues: string) => string;
  woke: (n: number, cues: string, rest: number) => string;
  none: (n: number) => string;
  go: (app: string) => string;
  sees: (same: boolean, app: string, n: number, all: number) => string;
  awake: (n: number) => string;
  from: (app: string, cues: string) => string;
  forget: string; forgetThis: (text: string) => string;
  seeds: [string, AppName, string, string[]][];
  questions: Question[]; tell: string[];
  /** How a question, and a request, open when no question mark says so. Read against said() in core.ts: words with their accents, each ended by a space. */
  asks: RegExp; orders: RegExp; stop: string; kin: [RegExp, string[]][];
}

export const WORDS: Record<DemoLang, Words> = {
  en: {
    page: {
      docTitle: "Demo: Selective Memory Brain", title: "Tell one AI app. Ask another.",
      lead: "Seven pretend AI chats, one brain. No account needed. The memories are made up, and nothing you type leaves this page.",
      signUp: "Sign up", pick: "Pick an app", chat: "Simulated AI chat", log: "Conversation", send: "Send", message: "Message", placeholder: "Tell it a fact, or ask",
      brain: "The brain", saved: "Saved memories", reset: "Start over",
      sleepTitle: "Memories sleep until needed", sleep: "Each memory carries a few cues. Your message wakes the ones whose cues it touches. The rest stay out of the chat.",
      realTitle: "What's real in this demo", real1: "The cue matching runs live on what you type.", real2: "The chats are simulated and the replies are scripted. No AI is running.", real3: "Close the page and everything you added is gone.",
      differTitle: "How the real one differs", differ1: "It needs an account, and connects to AI apps that support MCP connectors. Some of them need a paid plan for that.", differ2: "Your AI app picks the cues when it saves a memory.", differ3: "It also matches by meaning, not only by word.",
      ctaTitle: "Try it with your own apps", cta: "It's in beta. If you use two or more AI apps every week, come and tell us what breaks.", ctaButton: "Become a tester", ctaWhere: "Create an account at selectivememorybrain.com.",
      independent: "An independent project: none of these apps made it or endorse it.",
    },
    same: on => `Same brain: ${on ? "on" : "off"}`,
    hello: app => `A brand-new chat in ${app}. Ask me something.`, got: "Got it. I'll remember that.",
    fits: "Here's what you've told me that fits:", unknown: "I don't have anything on that yet. Tell me and I'll remember it.",
    savedCues: c => `Saved. Cues: ${c}`,
    woke: (n, c, rest) => `${n} woke (${c.includes(",") ? "cues" : "cue"}: ${c}). ${rest} stayed asleep.`,
    none: n => `Nothing woke. This app can see ${n} ${n === 1 ? "memory" : "memories"}.`,
    go: app => `Switch to ${app} and ask`,
    sees: (same, app, n, all) => same ? `Every app sees all ${all}.` : `${app} sees only its own: ${n} of ${all}.`,
    awake: n => n ? `${n} awake.` : "All asleep.",
    from: (app, c) => `Told to ${app}. Cues: ${c}`, forget: "Forget", forgetThis: x => `Forget: ${x}`,
    seeds: [
      ["veg", "Claude", "I'm vegetarian now, no fish either.", ["vegetarian", "dinner", "cook", "recipe", "restaurant"]],
      ["trip", "Claude", "Flying to Lisbon March 14, back March 21.", ["lisbon", "trip", "flight", "travel", "packing"]],
      ["dog", "Claude", "Biscuit the beagle needs a kennel when I travel. It fills up early.", ["biscuit", "dog", "kennel", "trip", "travel"]],
      ["launch", "Claude", "The product launch moved to April 9.", ["launch", "deadline", "release"]],
      ["mail", "Claude", "I like emails short, with no exclamation marks.", ["email", "draft", "reply to"]],
      ["ana", "Gemini", "My sister Ana's birthday is May 2. She loves ceramics.", ["ana", "sister", "birthday", "gift"]],
      ["run", "Grok", "Training for a 10K. Flat routes only.", ["run", "running", "10k", "training"]],
      ["car", "Copilot", "The car needs a service at 60,000 miles.", ["car", "mechanic", "service"]],
      ["paint", "ChatGPT", "Kitchen paint is a warm white, two coats left to do.", ["kitchen", "paint", "remodel"]],
      ["book", "Manus", "Book club meets on the first Thursday of the month.", ["book club", "reading", "thursday"]],
    ],
    questions: [
      { ask: "What should I cook on Friday?", needs: ["veg"], knows: "Mushroom risotto with a green salad. No meat, no fish.", blank: "Roast salmon with lemon is quick. Anything you don't eat?" },
      { ask: "What's left to do for my trip?", needs: ["trip", "dog"], knows: "You fly to Lisbon March 14 and return March 21. Book Biscuit's kennel now, since it fills up early.", blank: "Which trip? Tell me where you're going and when." },
      { ask: "Draft an email about the launch.", needs: ["launch", "mail"], knows: "\u201cHi all, the launch has moved to April 9. Please update your plans. Thanks.\u201d Kept short, no exclamation marks.", blank: "Sure. What's launching, and on what date?" },
    ],
    tell: ["My son Leo starts guitar lessons in June.", "I can't stand cilantro in food.", "I'd rather take trains than fly."],
    // "What should I", not "What I like"; "Can you", not "Can openers"; "When is", not "When I travel".
    asks: /^(?:(?:what|who|how) (?!(?:i|im|ive|my|we|our|he|she|they|you|it|its|the|a|an|matters|makes) )|which (?!means |is why )|(?:when|where|why) (?:am|is|are|was|were|do|does|did|can|could|should|would|will|has|have|to|not) |(?:what|who|how|when|where|why)s |(?:am i|is|are|does) |(?:can|could|should|would|will) (?:i|you|we|he|she|it|they|my|our|your|the|a|an|this|that|these|those|there|any|anyone) |(?:do|did) (?:i|you|we|he|she|they|any|anyone) )/,
    // "Plan a trip", not "Plan B is the beach", "Pick up Leo at five" or "Remind me to call Ana".
    orders: /^(?:(?:draft|write|help|plan|pick|suggest|find|give|show|make|recommend) (?!(?:up|sure|every|my own|is|are|was|[b-z]) |\p{L}+ (?:is|are|was|were|has|have|gives?|needs?|closes?|opens?) )|tell me |remind (?!me (?:to|that) ))/u,
    stop: "a an the i im ive id ill my me we our you your is are was were be been am do does did have has had to of in on at for and or but not no with than then that this it its they she he her his from by as so just now really very would will can cant rather like start need want get about when there stand what where who why how which could should",
    kin: [
      [/allerg|vegan|vegetarian|gluten|\beat\b|food|diet/, ["dinner", "cook", "recipe", "restaurant", "food"]],
      [/train|\bfly|flight|trip|travel|hotel|vacation/, ["travel", "trip", "flight", "booking"]],
      [/birthday|\bson\b|daughter|wife|husband|\bmom\b|\bdad\b|sister|brother|friend/, ["family", "birthday", "gift"]],
      [/\bwork|boss|client|meeting|deadline/, ["work", "meeting", "deadline"]],
    ],
  },
  es: {
    page: {
      docTitle: "Demo: Selective Memory Brain", title: "Dile algo a una app de IA. Pregúntale a otra.",
      lead: "Siete chats de IA simulados, un solo cerebro. Sin cuenta. Los recuerdos son inventados y nada de lo que escribes sale de esta página.",
      signUp: "Crear cuenta", pick: "Elige una app", chat: "Chat de IA simulado", log: "Conversación", send: "Enviar", message: "Mensaje", placeholder: "Dile un dato o pregunta",
      brain: "El cerebro", saved: "Recuerdos guardados", reset: "Empezar de nuevo",
      sleepTitle: "Los recuerdos duermen hasta que hacen falta", sleep: "Cada recuerdo lleva unas pistas. Tu mensaje despierta los que tienen una pista que toca. Los demás se quedan fuera del chat.",
      realTitle: "Qué es real en esta demo", real1: "La búsqueda por pistas funciona en vivo con lo que escribes.", real2: "Los chats son simulados y las respuestas están escritas de antemano. No hay ninguna IA funcionando.", real3: "Al cerrar la página se borra todo lo que añadiste.",
      differTitle: "En qué se diferencia el real", differ1: "Necesita una cuenta y se conecta con apps de IA compatibles con conectores MCP. Algunas piden un plan de pago para eso.", differ2: "Tu app de IA elige las pistas al guardar un recuerdo.", differ3: "También busca por significado, no solo por palabra.",
      ctaTitle: "Pruébalo con tus propias apps", cta: "Está en beta. Si usas dos o más apps de IA cada semana, ven y cuéntanos qué falla.", ctaButton: "Quiero probarlo", ctaWhere: "Crea una cuenta en selectivememorybrain.com.",
      independent: "Es un proyecto independiente: ninguna de estas apps lo hizo ni lo respalda.",
    },
    same: on => `Mismo cerebro: ${on ? "sí" : "no"}`,
    hello: app => `Un chat nuevo en ${app}. Pregúntame algo.`, got: "Entendido. Lo recordaré.",
    fits: "Esto es lo que me has contado que encaja:", unknown: "Todavía no sé nada de eso. Cuéntamelo y lo recordaré.",
    savedCues: c => `Guardado. Pistas: ${c}`,
    woke: (n, c, rest) => `${n === 1 ? "Despertó 1" : `Despertaron ${n}`} (${c.includes(",") ? "pistas" : "pista"}: ${c}). ${rest === 1 ? "Siguió durmiendo 1" : `Siguieron durmiendo ${rest}`}.`,
    none: n => `No despertó ninguno. Esta app puede ver ${n} ${n === 1 ? "recuerdo" : "recuerdos"}.`,
    go: app => `Cambia a ${app} y pregunta`,
    sees: (same, app, n, all) => same ? `Todas las apps ven los ${all}.` : `${app} solo ve los suyos: ${n} de ${all}.`,
    awake: n => n ? `${n} ${n === 1 ? "despierto" : "despiertos"}.` : "Todos duermen.",
    from: (app, c) => `Se lo dijiste a ${app}. Pistas: ${c}`, forget: "Olvidar", forgetThis: x => `Olvidar: ${x}`,
    seeds: [
      ["veg", "Claude", "Ahora sigo una dieta vegetariana, sin pescado.", ["vegetariana", "cena", "cocinar", "receta", "restaurante"]],
      ["trip", "Claude", "Vuelo a Lisboa el 14 de marzo y vuelvo el 21.", ["lisboa", "viaje", "vuelo", "viajar", "maleta"]],
      ["dog", "Claude", "Canela, la beagle, necesita guardería cuando viajo. Se llena pronto.", ["canela", "perra", "guardería", "viaje", "viajar"]],
      ["launch", "Claude", "El lanzamiento del producto pasó al 9 de abril.", ["lanzamiento", "fecha límite", "estreno"]],
      ["mail", "Claude", "Me gustan los correos cortos, sin signos de exclamación.", ["correo", "borrador", "responder"]],
      ["ana", "Gemini", "El cumpleaños de mi hermana Ana es el 2 de mayo. Le encanta la cerámica.", ["ana", "hermana", "cumpleaños", "regalo"]],
      ["run", "Grok", "Entreno para una carrera de 10K. Solo rutas planas.", ["correr", "carrera", "10k", "entreno"]],
      ["car", "Copilot", "El auto necesita servicio a las 60,000 millas.", ["auto", "mecánico", "servicio"]],
      ["paint", "ChatGPT", "La pintura de la cocina es blanco cálido y faltan dos capas.", ["cocina", "pintura", "remodelación"]],
      ["book", "Manus", "El club de lectura se reúne el primer jueves del mes.", ["club de lectura", "lectura", "jueves"]],
    ],
    questions: [
      { ask: "¿Qué puedo cocinar el viernes?", needs: ["veg"], knows: "Risotto de hongos con ensalada verde. Sin carne ni pescado.", blank: "Salmón al horno con limón, que es rápido. ¿Hay algo que no comas?" },
      { ask: "¿Qué me falta para el viaje?", needs: ["trip", "dog"], knows: "Vuelas a Lisboa el 14 de marzo y vuelves el 21. Reserva ya la guardería de Canela, porque se llena pronto.", blank: "¿Qué viaje? Dime adónde vas y cuándo." },
      { ask: "Escribe un correo sobre el lanzamiento.", needs: ["launch", "mail"], knows: "«Hola a todos: el lanzamiento pasó al 9 de abril. Por favor, actualicen sus planes. Gracias.» Corto y sin signos de exclamación.", blank: "Claro. ¿Qué se lanza y en qué fecha?" },
    ],
    tell: ["Mi hijo Leo empieza clases de guitarra en junio.", "No soporto el cilantro en la comida.", "Prefiero el tren al avión."],
    // The accent tells "Cómo" (how) from "Como" (I eat, or since), so a bare como, cuando or donde opens a fact.
    asks: /^(?:(?:(?:y|a|al|con|de|en|para|por|desde|hasta|sobre) )?(?:qué|cuál(?:es)?|cuándo|dónde|adónde|quién(?:es)?|cómo|cuánt[oa]s?) |(?:cual(?:es)?|por que|adonde) |que (?!no |yo |tenga|sea|conste |sepas )|cuant[oa]s? (?!m[aá]s |menos |antes )|quien(?:es)? (?:es|son|era|fue) )/,
    // "Recuérdame el viaje" asks; "Recuérdame comprar pan" and "Recuérdame que..." tell.
    orders: /^(?:puedes (?!llamarme )|escr[ií]be(?:me)? |redacta |ay[uú]dame |planea |elige |sugi[eé]re(?:me)? |b[uú]sca(?:me)? |dame |mu[eé]stra(?:me)? (?!de )|dime |haz(?:me)? |recomi[eé]nda(?:me)? |recu[eé]rdame (?!que |\p{L}+[aei]r(?:me|l[aeo]s?)? ))/u,
    stop: "el la los las un una unos unas yo mi mis me tu tus su sus es son era soy estoy esta esto ese esa de del en al a con sin por para y o pero no que se lo le les ya muy mas como cuando donde hay tengo tiene quiero necesito prefiero ahora solo empieza soporto quien quienes cual cuales adonde porque puedo debo",
    kin: [
      [/alergi|vegan|vegetarian|gluten|comida|dieta|(?:^|[.;] *|\b(?:yo|no|solo|siempre|nunca|tampoco|tambien|ya|casi|lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|dias|noches|casa) )como\b/, ["cena", "cocinar", "receta", "restaurante", "comida"]],
      [/\btren|avion|vuelo|viaj|hotel|vacacion/, ["viaje", "viajar", "vuelo", "reserva"]],
      [/cumpleanos|\bhij[oa]|espos[oa]|mama|(?:^|\b(?!(?:la|una|con) )[a-z]+ )papa\b|herman[oa]|amig[oa]/, ["familia", "cumpleaños", "regalo"]],
      [/trabajo|jef[ea]|cliente|reunion|fecha limite/, ["trabajo", "reunión", "fecha límite"]],
    ],
  },
};
