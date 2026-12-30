// Made-up cases for scripts/eval/bilingual.ts: does a memory wake more often
// from a message in the other language when its cues are in two languages?
// Nothing here comes from a real memory.
//
// Written and committed before the saving instructions asked for two languages.
// Don't change a case to move a number: if one is wrong, fix it, say so, and
// score every arm again.
//
// Every arm but the first gives a memory FOUR cues, so a lift can't come from
// having more of them. Two sets, reported apart:
//   pr111  the 20 concepts of accent-cases.ts, unchanged, with two more cues in
//          each language. Its `two` arm is the live run of Dec 29 (50% each way).
//          Two of its old Spanish cues repeat a word of their Spanish message
//          (passport, aquarium), which helps the bilingual arms on those two.
//   new    20 more, whose cues share no content word with their messages in
//          either language (test/unit/bilingual-cases.test.ts checks it).

import { CONCEPTS, FILLER, QUIET } from "./accent-cases.js";

export type Two = "en" | "es";
export interface Told { summary: string; cues: [string, string, string, string]; ask: string }
export interface Pair { id: string; en: Told; es: Told; /** The same message in Spanglish, where the set has one. */ sg?: string }

/** Two more cues in each language for each concept of accent-cases.ts. */
export const MORE: Record<string, Record<Two, [string, string]>> = {
  passport: { en: ["my passport", "the blue folder"], es: ["mi pasaporte", "la carpeta azul"] },
  violin: { en: ["violin class", "Mrs. Lindqvist"], es: ["mi clase de violín", "la señora Lindqvist"] },
  aquarium: { en: ["change the filter", "cleaning the tank"], es: ["cambiar el filtro", "limpiar el acuario"] },
  sourdough: { en: ["homemade bread dough", "flour and water jar"], es: ["masa para pan casero", "frasco de harina y agua"] },
  camping: { en: ["Lake Verden", "trip with the cousins"], es: ["lago Verden", "viaje con los primos"] },
  bicycle: { en: ["squeaky chain", "chain oil"], es: ["cadena que rechina", "aceite para la cadena"] },
  chess: { en: ["regional tournament", "chess openings"], es: ["torneo regional", "aperturas de ajedrez"] },
  peanut: { en: ["allergic nephew", "no peanuts"], es: ["sobrino alérgico", "nada de cacahuate"] },
  receipts: { en: ["tax return", "top shelf box"], es: ["declaración de impuestos", "caja del estante"] },
  printer: { en: ["spare cartridges", "printer supplies"], es: ["cartuchos de repuesto", "cosas de la impresora"] },
  soup: { en: ["smoked paprika", "lentils with vinegar"], es: ["pimentón ahumado", "lentejas con vinagre"] },
  nightshift: { en: ["aunt at the hospital", "Rosalind's schedule"], es: ["la tía del hospital", "horario de Rosalinda"] },
  tomatoes: { en: ["watering the tomatoes", "balcony garden"], es: ["regar los tomates", "huerto del balcón"] },
  umbrella: { en: ["lost umbrella", "theatre lost and found"], es: ["paraguas perdido", "objetos perdidos del teatro"] },
  glasses: { en: ["new lenses", "eye exam"], es: ["lentes nuevos", "examen de los ojos"] },
  schoolplay: { en: ["Emil's performance", "theatre costume"], es: ["función de Emilio", "disfraz para la obra"] },
  guitar: { en: ["light gauge strings", "phosphor bronze"], es: ["cuerdas ligeras", "bronce fosforado"] },
  paint: { en: ["hallway walls", "satin finish"], es: ["paredes del pasillo", "acabado satinado"] },
  cat: { en: ["booster shot", "the cat's shots"], es: ["refuerzo de la gata", "inyección de Mazapán"] },
  crown: { en: ["dentist appointment", "lower left molar"], es: ["cita con la dentista", "muela de abajo"] },
};

const p = (id: string, en: [string, Told["cues"], string], es: [string, Told["cues"], string]): Pair =>
  ({ id, en: { summary: en[0], cues: en[1], ask: en[2] }, es: { summary: es[0], cues: es[1], ask: es[2] } });

export const NEW_PAIRS: Pair[] = [
  p("remote", ["The garage door opener takes a CR2032 battery", ["garage remote", "clicker battery", "garage opener", "the gate clicker"], "the car is stuck outside, nothing happens when I press the button"],
    ["El control del portón usa una pila CR2032", ["control del portón", "pila del control", "portón eléctrico", "control del garaje"], "El coche se quedó afuera, aprieto el botón y no pasa nada"]),
  p("wifi", ["Guest wifi is called Heron and the network card is taped under the router", ["guest wifi", "router card", "internet for visitors", "the wifi name"], "my friends are here and want to get online"],
    ["El wifi de invitados se llama Garza y la tarjeta está pegada debajo del router", ["wifi de invitados", "tarjeta del router", "internet para visitas", "nombre del wifi"], "Llegaron mis amigos y quieren conectarse"]),
  p("knee", ["The physio said ten minutes of stairs a day for the right knee", ["knee exercises", "physio plan", "stairs routine", "my bad knee"], "my leg feels stiff this morning, what was I supposed to do?"],
    ["La fisio mandó diez minutos de escaleras al día para la rodilla derecha", ["ejercicios de rodilla", "plan de la fisio", "rutina de escaleras", "la rodilla mala"], "Amanecí con la pierna tiesa, ¿qué me tocaba hacer?"]),
  p("plumber", ["Duarte the plumber shuts the water off at the valve behind the washing machine", ["water valve", "Duarte the plumber", "shut off the water", "behind the washer"], "the pipe burst and the kitchen floor is flooding"],
    ["El plomero Duarte cierra el agua en la llave detrás de la lavadora", ["llave de paso", "Duarte el plomero", "cerrar el agua", "detrás de la lavadora"], "Se reventó un tubo y se está inundando la cocina"]),
  p("anniversary", ["The wedding anniversary dinner is at Casa Olmo on October 14", ["anniversary dinner", "table at Casa Olmo", "wedding anniversary", "dinner reservation"], "did I plan anything romantic for my wife this autumn?"],
    ["La cena de aniversario de bodas es en Casa Olmo el 14 de octubre", ["cena de aniversario", "mesa en Casa Olmo", "aniversario de bodas", "reservación de la cena"], "¿Planeé algo romántico para mi esposa este otoño?"]),
  p("suitcase", ["The big suitcase has a broken wheel; borrow Nadia's for long trips", ["broken suitcase", "Nadia's luggage", "suitcase wheel", "borrow a suitcase"], "I start packing tonight, what do I put my clothes in?"],
    ["La maleta grande tiene una rueda rota; pedir la de Nadia para viajes largos", ["maleta rota", "equipaje de Nadia", "rueda de la maleta", "pedir una maleta"], "Hoy en la noche empiezo a empacar, ¿dónde meto la ropa?"]),
  p("coffee", ["Switched to decaf after 2 pm because of bad sleep", ["decaf coffee", "no caffeine", "afternoon coffee", "less coffee"], "I'm dozing off at my desk, should I grab an espresso?"],
    ["Cambié a descafeinado después de las 2 porque dormía mal", ["café descafeinado", "sin cafeína", "café de la tarde", "menos café"], "Me estoy quedando dormido en el escritorio, ¿me tomo un expreso?"]),
  p("landlord", ["The landlord wants 60 days' notice before anyone moves out", ["notice to the landlord", "end of the lease", "60 days notice", "moving out"], "I found a nicer apartment, when can I leave this one?"],
    ["El casero pide 60 días de aviso antes de mudarse", ["aviso al casero", "fin del contrato", "60 días de aviso", "dejar la renta"], "Encontré un departamento más bonito, ¿cuándo puedo irme de este?"]),
  p("podcast", ["The podcast is recorded on Tuesdays in Ivan's basement, two microphones", ["podcast recording", "the microphones", "Ivan's basement", "new episode"], "what do I need to bring for the show this week?"],
    ["El pódcast se graba los martes en el sótano de Iván, con dos micrófonos", ["grabar el pódcast", "los micrófonos", "el sótano de Iván", "episodio nuevo"], "¿Qué tengo que llevar para el programa de esta semana?"]),
  p("snowtires", ["The snow tires are stored at Bellweather Garage until November", ["snow tires", "winter wheels", "tire storage", "Bellweather Garage"], "the roads are icy already, is the car ready?"],
    ["Las llantas de nieve están guardadas en el taller Bellweather hasta noviembre", ["llantas de nieve", "llantas de invierno", "guardar las llantas", "taller Bellweather"], "Ya hay hielo en la carretera, ¿está listo el coche?"]),
  p("volcano", ["Daughter Ines's science project on volcanoes is due February 8", ["volcano project", "science homework", "Ines's model", "baking soda volcano"], "what does my girl still have to hand in to her teacher?"],
    ["El proyecto de ciencias de mi hija Inés sobre volcanes se entrega el 8 de febrero", ["proyecto del volcán", "tarea de ciencias", "maqueta de Inés", "volcán de bicarbonato"], "¿Qué le falta a mi niña por llevarle a la maestra?"]),
  p("freezer", ["The freezer in the garage trips the breaker; use the left socket", ["garage freezer", "tripped breaker", "left socket", "freezer plug"], "half the house went dark and the meat is thawing"],
    ["El congelador de la cochera bota el breaker; usar el enchufe izquierdo", ["congelador de la cochera", "se botó el breaker", "enchufe izquierdo", "cable del congelador"], "Media casa se quedó a oscuras y la carne se está echando a perder"]),
  p("haircut", ["Haircuts with Benito every five weeks, number three on the sides", ["haircut", "Benito the barber", "number three on the sides", "beard trim"], "I look shaggy and I have an interview on Monday"],
    ["Corte de pelo con Benito cada cinco semanas, del tres a los lados", ["corte de pelo", "Benito el barbero", "del tres a los lados", "arreglar la barba"], "Ando muy greñudo y tengo entrevista el lunes"]),
  p("choir", ["Choir rehearsal moved to the chapel, Wednesdays at seven", ["choir rehearsal", "Wednesday at the chapel", "choir practice", "the tenors"], "my voice is hoarse, can I skip it this week?"],
    ["El ensayo del coro se pasó a la capilla, los miércoles a las siete", ["ensayo del coro", "miércoles en la capilla", "práctica del coro", "los tenores"], "Estoy ronco, ¿puedo faltar esta semana?"]),
  p("bees", ["The beehives get checked in the evening, never when it's windy", ["the beehives", "honey harvest", "bee suit", "checking the hives"], "it's blowing hard today, do I still go look at the insects?"],
    ["Las colmenas se revisan al atardecer, nunca con viento", ["las colmenas", "cosecha de miel", "traje de apicultor", "revisar las colmenas"], "Hoy sopla muy fuerte, ¿igual voy a ver a los insectos?"]),
  p("dress", ["The blue dress is at the tailor on Finch Road, ready Saturday", ["blue dress", "the tailor", "dress alterations", "pick up the dress"], "what am I wearing to my cousin's party?"],
    ["El vestido azul está con la costurera de la calle Finch, listo el sábado", ["vestido azul", "la costurera", "arreglo del vestido", "recoger el vestido"], "¿Qué me voy a poner para la fiesta de mi prima?"]),
  p("compost", ["Eggshells yes, citrus no, in the compost bin", ["compost bin", "kitchen scraps", "compost rules", "eggshells"], "can I throw the orange peels in there too?"],
    ["En la composta, cáscaras de huevo sí, cítricos no", ["la composta", "restos de cocina", "reglas de la composta", "cáscaras de huevo"], "¿Puedo echar ahí lo que sobra de las naranjas?"]),
  p("motorcycle", ["The motorcycle course is three Saturdays and costs 240", ["motorcycle course", "motorcycle lessons", "bike license", "riding school"], "how much should I save before I can go around on two wheels?"],
    ["El curso de moto son tres sábados y cuesta 240", ["curso de moto", "clases de moto", "licencia de motociclista", "escuela de manejo"], "¿Cuánto tengo que ahorrar para poder andar en dos ruedas?"]),
  p("jam", ["Fig jam: one kilo of figs, 600 grams of sugar, juice of two lemons", ["fig jam", "grandma's preserves", "jam recipe", "jars of jam"], "the tree in the yard is loaded, what do I do with all that fruit?"],
    ["Mermelada de higo: un kilo de higos, 600 gramos de azúcar, jugo de dos limones", ["mermelada de higo", "conservas de la abuela", "receta de mermelada", "frascos de mermelada"], "El árbol del patio está cargadísimo, ¿qué hago con tanta fruta?"]),
  p("telescope", ["The telescope lens is cleaned with the small blower, never with cloth", ["telescope lens", "lens blower", "cleaning the telescope", "stargazing"], "the moon looks blurry tonight, can I wipe it?"],
    ["El lente del telescopio se limpia con la perilla de aire, nunca con trapo", ["lente del telescopio", "perilla de aire", "limpiar el telescopio", "ver las estrellas"], "La luna se ve borrosa hoy, ¿le paso un pañuelo?"]),
];

export const SETS: Record<"pr111" | "new", Pair[]> = {
  pr111: CONCEPTS.map(c => {
    const told = (l: Two): Told => ({ summary: c[l].summary, cues: [...c[l].cues, ...MORE[c.id][l]] as Told["cues"], ask: c[l].ask });
    return { id: c.id, en: told("en"), es: told("es"), sg: c.sg.ask };
  }),
  new: NEW_PAIRS,
};

/** Which cues a memory gets, from its own language's four and the other's. */
export const ARMS = {
  two: (own: string[], _other: string[]) => own.slice(0, 2),
  "same 4": (own: string[], _other: string[]) => own.slice(0, 4),
  "3+1": (own: string[], other: string[]) => [...own.slice(0, 3), other[0]],
  "2+2": (own: string[], other: string[]) => [...own.slice(0, 2), ...other.slice(0, 2)],
} as const;
export type Arm = keyof typeof ARMS;
export const ARM_NAMES = Object.keys(ARMS) as Arm[];

/** Off-topic messages in both languages: nothing should wake. */
export const OFF_TOPIC: Record<Two, string[]> = { en: QUIET.en, es: QUIET.es };

/** More messages that should wake nothing, for the guard on the built-in model
 *  (src/meaning-guard.ts). Written and committed before the guard, and not used
 *  to choose its numbers: they are the check on it. Ordinary chat, short
 *  replies included, and three languages the instructions never mention. */
export const HELD_OUT: Record<Two | "sg" | "other", string[]> = {
  en: [
    "thanks, that's perfect", "make it shorter and a bit friendlier", "what's the difference between a llama and an alpaca", "write a regex that matches a hex color",
    "ok, go on", "who painted the Sistine Chapel ceiling", "summarize this article in three bullets", "why do cats purr", "convert 70 miles per hour to kilometers",
    "give me a synonym for stubborn", "is Pluto a planet again", "explain compound interest like I'm twelve", "what year did the Titanic sink", "can you fix the grammar in this paragraph",
    "how does a heat pump work", "write a haiku about traffic", "what's the capital of Mongolia", "tell me a joke about accountants", "how long do I boil an egg", "is it safe to mix bleach and ammonia",
    "draft a polite no to a sales pitch", "what does the fox say", "which element has the symbol W", "no, the second option", "compare Rust and Go for a small CLI",
    "when was the printing press invented", "how do tides work", "turn this list into a table", "what are the rules of offside", "why is the sky blue",
  ],
  es: [
    "gracias, quedó perfecto", "hazlo más corto y un poco más amable", "¿cuál es la diferencia entre una llama y una alpaca?", "escribe una expresión regular para un color hexadecimal",
    "sí, dale", "¿quién pintó el techo de la Capilla Sixtina?", "resume este artículo en tres puntos", "¿por qué ronronean los gatos?", "convierte 70 millas por hora a kilómetros",
    "dame un sinónimo de terco", "¿Plutón ya es planeta otra vez?", "explícame el interés compuesto como si tuviera doce años", "¿en qué año se hundió el Titanic?", "corrige la gramática de este párrafo",
    "¿cómo funciona una bomba de calor?", "escribe un haiku sobre el tráfico", "¿cuál es la capital de Mongolia?", "cuéntame un chiste de contadores", "¿cuánto tiempo hiervo un huevo?", "¿es peligroso mezclar cloro con amoniaco?",
    "redacta un no amable para un vendedor", "que significa la palabra resiliencia", "que elemento tiene el simbolo W", "no, la segunda opción", "compara Rust y Go para un programa chico",
    "cuando se invento la imprenta", "¿cómo funcionan las mareas?", "pasa esta lista a una tabla", "¿cuáles son las reglas del fuera de juego?", "¿por qué el cielo es azul?",
  ],
  sg: [
    "gracias bro, that works", "hazlo más short y un poco más friendly", "¿cuál es la difference entre TCP y UDP?", "ok pero en inglés please", "resume este article en tres bullets",
    "dame un synonym de terco", "¿cómo funciona un heat pump?", "write it otra vez pero más formal", "¿cuál es el capital de Mongolia?", "cuéntame un joke de contadores",
  ],
  other: [
    "merci, c'est parfait", "quelle est la capitale de la Mongolie ?", "pourquoi le ciel est-il bleu ?", "résume cet article en trois points", "explique-moi les marées",
    "obrigado, ficou ótimo", "qual é a capital da Mongólia?", "por que o céu é azul?", "resuma este artigo em três pontos", "me conta uma piada de contador",
    "danke, das passt so", "was ist die Hauptstadt der Mongolei?", "warum ist der Himmel blau?", "空はなぜ青いの？", "モンゴルの首都はどこ？",
  ],
};

/** The new facts asked about the way people often do: with one word of the
 *  first cue in that language, never the whole cue but
 *  for "haircut" and "la composta". For what a guard that wants
 *  a shared word still lets through. */
export const WORD_ASKS: Record<string, Record<Two, string>> = {
  remote: { en: "the remote died again, what does it need?", es: "se murió otra vez el control, ¿qué lleva?" },
  wifi: { en: "what's the wifi for people who come over?", es: "¿cuál es el wifi para la gente que viene?" },
  knee: { en: "how many minutes was I doing the exercises?", es: "¿cuántos minutos eran los ejercicios?" },
  plumber: { en: "where do I turn the valve?", es: "¿dónde está la llave para que deje de salir agua?" },
  anniversary: { en: "what did we settle on for our anniversary?", es: "¿en qué quedamos para el aniversario?" },
  suitcase: { en: "can I take the big suitcase to Peru?", es: "¿puedo llevarme la maleta grande a Perú?" },
  coffee: { en: "is it too late for a coffee?", es: "¿ya es muy tarde para un café?" },
  landlord: { en: "how early do I tell the landlord?", es: "¿con cuánto tiempo le digo al casero?" },
  podcast: { en: "are we doing the podcast on Tuesday?", es: "¿el martes hacemos el pódcast?" },
  snowtires: { en: "who has my tires?", es: "¿quién tiene mis llantas?" },
  volcano: { en: "when is the volcano thing due?", es: "¿para cuándo es lo del volcán?" },
  freezer: { en: "where should I plug in the freezer?", es: "¿dónde enchufo el congelador?" },
  haircut: { en: "do I need a haircut before the trip?", es: "¿me toca corte antes del viaje?" },
  choir: { en: "did the choir change rooms?", es: "¿el coro cambió de lugar?" },
  bees: { en: "should I open my beehives now?", es: "¿abro mis colmenas ahora?" },
  dress: { en: "is my dress ready?", es: "¿ya está mi vestido?" },
  compost: { en: "does this go in the compost?", es: "¿esto va en la composta?" },
  motorcycle: { en: "how long is the motorcycle thing?", es: "¿cuánto dura lo de la moto?" },
  jam: { en: "how much sugar for the jam?", es: "¿cuánta azúcar lleva la mermelada?" },
  telescope: { en: "the telescope is full of dust", es: "el telescopio está lleno de polvo" },
};
export { FILLER };
