// Paired, made-up cases for recall across languages and with or without
// accents, for scripts/eval/accents.ts. Nothing here comes from a real memory.
//
// Written and committed before accent folding was, and scored on the code
// without it first. Don't change a case to move a number: if one is wrong, fix
// it, say so, and score both sides again.
//
// Every message is a whole sentence as a person would send it. "Bare" typing
// (no accents, n for ñ) is made from the accented text by bare(), never
// written by hand, so both spellings of a case always say the same thing.

import { DREAM_CASES } from "./dream-cases.js";
import { RECALL_CASES } from "./recall-cases.js";

/** What someone types on a keyboard without accents: á -> a, ü -> u, ñ -> n. */
export const bare = (s: string) => s.replace(/\p{Script=Latin}/gu, c => c.normalize("NFD").replace(/\p{M}/gu, ""));

export const LANGS = ["en", "es", "sg", "ja"] as const;
export type Lang = (typeof LANGS)[number];

export interface Side { summary: string; cues: string[]; ask: string }
/** One fact told in English, Spanish, Spanglish and Japanese, with a message in
 *  each language that should wake it, whichever language it was saved in. */
export interface Concept { id: string; en: Side; es: Side; sg: Side; ja: Side }

export const CONCEPTS: Concept[] = [
  {
    id: "passport",
    en: { summary: "The passport is in the blue folder and expires in August", cues: ["passport renewal", "travel documents"], ask: "I'm flying abroad this summer, where did I put my ID papers?" },
    es: { summary: "El pasaporte está en la carpeta azul y vence en agosto", cues: ["renovación del pasaporte", "documentos de viaje"], ask: "Viajo al extranjero este verano, ¿dónde guardé mi identificación?" },
    sg: { summary: "El passport está en la blue folder y expira en agosto", cues: ["renovar el passport", "travel documents para el viaje"], ask: "Voy a volar out of the country este summer, ¿dónde está mi identificación?" },
    ja: { summary: "パスポートは青いフォルダーに入っていて、8月に期限が切れる", cues: ["パスポートの更新", "旅行の書類"], ask: "この夏に海外へ行くんだけど、身分証はどこにしまったっけ？" },
  },
  {
    id: "violin",
    en: { summary: "Violin lessons are on Thursday evenings with Mrs. Lindqvist", cues: ["violin teacher", "music lesson"], ask: "am I free on Thursday night or do I have to practise with my bow?" },
    es: { summary: "Las clases de violín son los jueves por la noche con la señora Lindqvist", cues: ["profesora de violín", "clase de música"], ask: "¿Estoy libre el jueves por la noche o tengo que tocar con el arco?" },
    sg: { summary: "Las violin lessons son los jueves en la noche con Mrs. Lindqvist", cues: ["mi maestra de violín", "la music class"], ask: "¿Estoy free el jueves at night o tengo que practicar con el arco?" },
    ja: { summary: "バイオリンのレッスンは木曜の夜、リンドクヴィスト先生と", cues: ["バイオリンの先生", "音楽のレッスン"], ask: "木曜の夜は空いてる？それとも弓の練習があったかな" },
  },
  {
    id: "aquarium",
    en: { summary: "The aquarium filter needs changing every three weeks", cues: ["fish tank", "aquarium filter"], ask: "the water where the goldfish live looks cloudy again" },
    es: { summary: "El filtro del acuario se cambia cada tres semanas", cues: ["la pecera", "filtro del acuario"], ask: "El agua donde nadan los pececitos está turbia otra vez" },
    sg: { summary: "El filter del aquarium se cambia every three weeks", cues: ["la fish tank", "cambiar el filter"], ask: "El agua de los goldfish está cloudy otra vez, ¿qué será?" },
    ja: { summary: "水槽のフィルターは3週間ごとに交換する", cues: ["水槽", "フィルター交換"], ask: "金魚の水がまた濁ってきた" },
  },
  {
    id: "sourdough",
    en: { summary: "The sourdough starter gets fed every Sunday morning", cues: ["sourdough starter", "feeding the starter"], ask: "I want to bake a loaf this weekend, is the yeast ready?" },
    es: { summary: "La masa madre se alimenta todos los domingos por la mañana", cues: ["masa madre", "alimentar la masa"], ask: "Quiero hornear una hogaza este fin de semana, ¿estará lista la levadura?" },
    sg: { summary: "El sourdough starter come todos los domingos in the morning", cues: ["mi sourdough", "darle de comer al starter"], ask: "Quiero hornear bread este weekend, ¿ya estará lista la levadura?" },
    ja: { summary: "サワードウの種には毎週日曜の朝に粉を足す", cues: ["サワードウ", "パン種の世話"], ask: "週末にパンを焼きたいんだけど、酵母はもう使える？" },
  },
  {
    id: "camping",
    en: { summary: "Camping at Lake Verden with the cousins in the second week of July", cues: ["camping trip", "tent and sleeping bags"], ask: "what are we doing with the family by the water in July?" },
    es: { summary: "Acampada en el lago Verden con los primos la segunda semana de julio", cues: ["ir de campamento", "tienda y sacos de dormir"], ask: "¿Qué vamos a hacer con la familia junto al agua en julio?" },
    sg: { summary: "Camping en Lake Verden con los primos la second week de julio", cues: ["el camping trip", "tent y sleeping bags"], ask: "¿Qué plan hay con la family by the water en julio?" },
    ja: { summary: "7月の第2週にいとこたちとヴェルデン湖でキャンプ", cues: ["キャンプ旅行", "テントと寝袋"], ask: "7月に家族と水辺で何をする予定だっけ？" },
  },
  {
    id: "bicycle",
    en: { summary: "The bicycle chain squeaks and needs oil before the spring rides", cues: ["bike chain", "bicycle repair"], ask: "why does it make that noise when I pedal?" },
    es: { summary: "La cadena de la bicicleta rechina y necesita aceite antes de la primavera", cues: ["cadena de la bici", "arreglar la bicicleta"], ask: "¿Por qué hace ese ruido cuando pedaleo?" },
    sg: { summary: "La chain de la bike hace ruido y necesita oil antes de spring", cues: ["la bike chain", "arreglar mi bike"], ask: "¿Por qué suena así when I pedal?" },
    ja: { summary: "自転車のチェーンがきしむので、春までに油をささないといけない", cues: ["自転車のチェーン", "自転車の修理"], ask: "ペダルをこぐと変な音がするのはなぜ？" },
  },
  {
    id: "chess",
    en: { summary: "Regional chess tournament on March 22; opening prep is the Caro-Kann", cues: ["chess tournament", "Caro-Kann"], ask: "which moves should I study with the black pieces this month?" },
    es: { summary: "Torneo regional de ajedrez el 22 de marzo; preparar la Caro-Kann", cues: ["torneo de ajedrez", "defensa Caro-Kann"], ask: "¿Qué jugadas debería estudiar con las piezas negras este mes?" },
    sg: { summary: "Chess tournament regional el 22 de marzo; estudiar la Caro-Kann", cues: ["mi chess tournament", "la opening Caro-Kann"], ask: "¿Qué moves tengo que estudiar con las piezas negras this month?" },
    ja: { summary: "3月22日に地区のチェス大会、カロ・カンの準備をする", cues: ["チェス大会", "カロ・カン"], ask: "今月は黒番の指し手を何から勉強すればいい？" },
  },
  {
    id: "peanut",
    en: { summary: "Nephew Tobias can't eat peanuts", cues: ["peanut allergy", "snacks for Tobias"], ask: "is it fine to bring those nut cookies when my sister's boy visits?" },
    es: { summary: "El sobrino Tobías no puede comer cacahuates", cues: ["alergia al cacahuate", "botana para Tobías"], ask: "¿Está bien llevar esas galletas de nuez cuando venga el hijo de mi hermana?" },
    sg: { summary: "Mi nephew Tobías no puede comer peanuts", cues: ["la peanut allergy", "snacks para Tobías"], ask: "¿Está bien llevar esas cookies de nuez cuando venga el hijo de mi sister?" },
    ja: { summary: "甥のトビアスはピーナッツを食べられない", cues: ["ピーナッツアレルギー", "トビアスのおやつ"], ask: "妹の息子が来るとき、あのナッツのクッキーを持っていっても大丈夫？" },
  },
  {
    id: "receipts",
    en: { summary: "Receipts for the tax return go in the shoebox on the top shelf", cues: ["tax receipts", "the shoebox"], ask: "my accountant wants proof of what I spent last year" },
    es: { summary: "Los recibos para la declaración van en la caja de zapatos del estante de arriba", cues: ["recibos de impuestos", "caja de zapatos"], ask: "Mi contador pide comprobantes de lo que gasté el año pasado" },
    sg: { summary: "Los receipts para los taxes van en la shoebox del estante de arriba", cues: ["receipts de los taxes", "la shoebox"], ask: "Mi accountant quiere pruebas de lo que gasté last year" },
    ja: { summary: "確定申告の領収書は棚の一番上の靴箱に入れる", cues: ["税金の領収書", "靴箱"], ask: "税理士さんに去年の支出の証拠を求められた" },
  },
  {
    id: "printer",
    en: { summary: "The printer takes toner cartridge KX-41; two spares are in the closet", cues: ["printer toner", "KX-41"], ask: "the pages are coming out faded, do we have more ink?" },
    es: { summary: "La impresora usa el tóner KX-41; hay dos de repuesto en el armario", cues: ["tóner de la impresora", "KX-41"], ask: "Las hojas están saliendo pálidas, ¿tenemos más tinta?" },
    sg: { summary: "La printer usa el toner KX-41; hay dos extra en el closet", cues: ["toner de la printer", "KX-41"], ask: "Las páginas salen muy faded, ¿tenemos más ink?" },
    ja: { summary: "プリンターのトナーはKX-41、予備が2つクローゼットにある", cues: ["プリンターのトナー", "KX-41"], ask: "印刷がかすれてきたけど、インクの予備はある？" },
  },
  {
    id: "soup",
    en: { summary: "Grandfather's lentil soup has smoked paprika and a splash of vinegar", cues: ["lentil soup", "grandpa's recipe"], ask: "what was the secret ingredient in that bowl he used to cook for us?" },
    es: { summary: "La sopa de lentejas del abuelo lleva pimentón ahumado y un chorrito de vinagre", cues: ["sopa de lentejas", "receta del abuelo"], ask: "¿Cuál era el ingrediente secreto del plato que él nos cocinaba?" },
    sg: { summary: "La lentil soup del abuelo lleva smoked paprika y un splash de vinagre", cues: ["la lentil soup", "receta de mi abuelo"], ask: "¿Cuál era el secret ingredient de lo que él nos cocinaba?" },
    ja: { summary: "おじいちゃんのレンズ豆スープには燻製パプリカと酢を少し入れる", cues: ["レンズ豆のスープ", "おじいちゃんのレシピ"], ask: "昔よく作ってくれたあの料理の隠し味は何だった？" },
  },
  {
    id: "nightshift",
    en: { summary: "Aunt Rosalind works nights at the hospital; call her after 4pm", cues: ["calling aunt Rosalind", "night shift"], ask: "is it too early to ring my mother's sister now?" },
    es: { summary: "La tía Rosalinda trabaja de noche en el hospital; llamarla después de las 4", cues: ["llamar a la tía Rosalinda", "turno de noche"], ask: "¿Es muy temprano para telefonear a la hermana de mi mamá?" },
    sg: { summary: "Mi tía Rosalinda trabaja nights en el hospital; call her después de las 4", cues: ["llamar a tía Rosalinda", "el night shift"], ask: "¿Es too early para marcarle a la hermana de mi mamá?" },
    ja: { summary: "ロザリンドおばさんは病院の夜勤なので、電話は午後4時以降に", cues: ["ロザリンドおばさんに電話", "夜勤"], ask: "母の妹に今かけるのは早すぎる？" },
  },
  {
    id: "tomatoes",
    en: { summary: "Planted cherry tomatoes on the balcony in April; water them at dusk", cues: ["cherry tomatoes", "balcony plants"], ask: "what time should I give the pots a drink?" },
    es: { summary: "Sembré tomates cherry en el balcón en abril; regarlos al anochecer", cues: ["tomates cherry", "plantas del balcón"], ask: "¿A qué hora debería echarles agua a las macetas?" },
    sg: { summary: "Planté cherry tomatoes en el balcony en abril; regarlos at dusk", cues: ["los cherry tomatoes", "plantas del balcony"], ask: "¿A qué hora les echo water a las macetas?" },
    ja: { summary: "4月にベランダにミニトマトを植えた、水やりは夕方", cues: ["ミニトマト", "ベランダの植物"], ask: "鉢に水をあげるのは何時ごろがいい？" },
  },
  {
    id: "umbrella",
    en: { summary: "Left the green umbrella at the Orpheum theatre cloakroom", cues: ["green umbrella", "Orpheum cloakroom"], ask: "it's going to rain, what happened to my brolly?" },
    es: { summary: "Dejé el paraguas verde en el guardarropa del teatro Orfeo", cues: ["paraguas verde", "guardarropa del Orfeo"], ask: "Va a llover, ¿qué pasó con mi sombrilla?" },
    sg: { summary: "Dejé la green umbrella en el cloakroom del teatro Orpheum", cues: ["mi green umbrella", "cloakroom del Orpheum"], ask: "It's gonna rain, ¿qué pasó con mi sombrilla?" },
    ja: { summary: "緑の傘をオルフェウム劇場のクロークに忘れてきた", cues: ["緑の傘", "劇場のクローク"], ask: "雨が降りそうだけど、私の雨具はどこへいった？" },
  },
  {
    id: "glasses",
    en: { summary: "New glasses prescription is minus 2.75; the optician is on Calder Street", cues: ["glasses prescription", "optician"], ask: "I can't read the street signs any more, who tests my sight?" },
    es: { summary: "La nueva graduación de los lentes es menos 2.75; la óptica está en la calle Calder", cues: ["graduación de los lentes", "la óptica"], ask: "Ya no leo los letreros de lejos, ¿quién me revisa la vista?" },
    sg: { summary: "La nueva prescription de los glasses es minus 2.75; el optician está en Calder Street", cues: ["prescription de mis glasses", "mi optician"], ask: "Ya no puedo leer los street signs, ¿quién me revisa la vista?" },
    ja: { summary: "新しい眼鏡の度数はマイナス2.75、眼鏡屋はカルダー通り", cues: ["眼鏡の度数", "眼鏡屋"], ask: "道路標識が読めなくなってきた、視力はどこで測るんだっけ" },
  },
  {
    id: "schoolplay",
    en: { summary: "Son Emil plays the lighthouse keeper in the school play on May 9", cues: ["school play", "lighthouse keeper"], ask: "when do I need to be in the audience for my kid?" },
    es: { summary: "Mi hijo Emilio hace de farero en la obra de la escuela el 9 de mayo", cues: ["obra de la escuela", "el farero"], ask: "¿Cuándo tengo que estar entre el público para ver a mi niño?" },
    sg: { summary: "Mi hijo Emilio es el lighthouse keeper en el school play el 9 de mayo", cues: ["el school play", "lighthouse keeper de Emilio"], ask: "¿Cuándo tengo que estar en el audience para ver a mi niño?" },
    ja: { summary: "息子のエミールが5月9日の学芸会で灯台守の役をする", cues: ["学芸会", "灯台守"], ask: "子どもの舞台を見に行くのはいつだった？" },
  },
  {
    id: "guitar",
    en: { summary: "The acoustic guitar uses light gauge phosphor bronze strings", cues: ["guitar strings", "acoustic guitar"], ask: "one just snapped while I was tuning, what should I order?" },
    es: { summary: "La guitarra acústica usa cuerdas ligeras de bronce fosforado", cues: ["cuerdas de guitarra", "guitarra acústica"], ask: "Se me rompió una mientras afinaba, ¿cuál debería pedir?" },
    sg: { summary: "La acoustic guitar usa cuerdas light de phosphor bronze", cues: ["cuerdas de la guitar", "mi acoustic guitar"], ask: "Se rompió una while I was tuning, ¿cuál debería pedir?" },
    ja: { summary: "アコースティックギターの弦はライトゲージのフォスファーブロンズ", cues: ["ギターの弦", "アコースティックギター"], ask: "チューニング中に1本切れたんだけど、どれを注文すればいい？" },
  },
  {
    id: "paint",
    en: { summary: "The hallway walls are painted in Harvest Straw, satin finish", cues: ["hallway paint", "Harvest Straw"], ask: "the kids scratched the corridor, which colour do I buy to cover it?" },
    es: { summary: "Las paredes del pasillo están pintadas de Paja de Cosecha, acabado satinado", cues: ["pintura del pasillo", "Paja de Cosecha"], ask: "Los niños rayaron el corredor, ¿qué color compro para taparlo?" },
    sg: { summary: "Las walls del pasillo están pintadas de Harvest Straw, satin finish", cues: ["la paint del pasillo", "color Harvest Straw"], ask: "Los niños rayaron el hallway, ¿qué color compro para taparlo?" },
    ja: { summary: "廊下の壁はハーベストストローという色、半つや仕上げ", cues: ["廊下のペンキ", "ハーベストストロー"], ask: "子どもが通路に傷をつけた、直すには何色を買えばいい？" },
  },
  {
    id: "cat",
    en: { summary: "Cat Marzipan gets her booster shot every October", cues: ["cat vaccination", "Marzipan"], ask: "when is the kitty due at the vet?" },
    es: { summary: "La gata Mazapán recibe su refuerzo cada octubre", cues: ["vacuna de la gata", "Mazapán"], ask: "¿Cuándo le toca a la minina ir al veterinario?" },
    sg: { summary: "Mi cat Mazapán recibe su booster shot cada octubre", cues: ["la vacuna del cat", "mi gata Mazapán"], ask: "¿Cuándo le toca a la kitty ir al vet?" },
    ja: { summary: "猫のマジパンは毎年10月に予防接種の追加を受ける", cues: ["猫の予防接種", "マジパン"], ask: "うちの子を動物病院に連れていくのはいつ？" },
  },
  {
    id: "crown",
    en: { summary: "Dr. Abara fits the new crown on the lower left molar on June 3", cues: ["dental crown", "Dr. Abara"], ask: "my tooth hurts when I chew, how long until it's fixed?" },
    es: { summary: "La doctora Abara pone la corona nueva en la muela inferior izquierda el 3 de junio", cues: ["corona dental", "doctora Abara"], ask: "Me duele el diente al masticar, ¿cuánto falta para que lo arreglen?" },
    sg: { summary: "La Dr. Abara pone la crown nueva en la lower left muela el 3 de junio", cues: ["mi dental crown", "cita con Dr. Abara"], ask: "Me duele el tooth cuando mastico, ¿cuánto falta para que lo arreglen?" },
    ja: { summary: "6月3日にアバラ先生が左下の奥歯に新しいかぶせ物を入れる", cues: ["歯のかぶせ物", "アバラ先生"], ask: "噛むと歯が痛い、治るまであとどれくらい？" },
  },
];

/** A cue that is word for word inside the message. The summary never holds the
 *  cue, so only the cue can match by its words. */
export interface Exact { cue: string; summary: string; message: string }

/** Accents, no ñ. */
export const ACCENTED: Exact[] = [
  { cue: "reunión", summary: "Marcela quiere las juntas los lunes a las nueve", message: "¿A qué hora es la reunión de esta semana?" },
  { cue: "matrícula", summary: "El pago de la escuela se hace en dos partes", message: "Hay que pagar la matrícula antes del viernes" },
  { cue: "camión azul", summary: "La mudanza la hace el señor Ferrer", message: "Ya llegó el camión azul a la casa nueva" },
  { cue: "jardín botánico", summary: "Entrada gratis los martes por la tarde", message: "Quiero ir al jardín botánico con mi suegra" },
  { cue: "débito automático", summary: "La luz se cobra sola el día cinco", message: "¿Está activo el débito automático de la luz?" },
  { cue: "Verónica", summary: "Trabaja en la biblioteca y presta novelas", message: "Dile a Verónica que ya terminé el libro" },
  { cue: "lámpara", summary: "El foco de la sala es de rosca chica", message: "Se fundió la lámpara de la sala" },
  { cue: "teléfono viejo", summary: "Las fotos de 2016 siguen en ese aparato", message: "¿Dónde quedó mi teléfono viejo?" },
  { cue: "plomería", summary: "Don Anselmo cobra por hora y trae sus piezas", message: "Necesito a alguien de plomería hoy mismo" },
  { cue: "sartén", summary: "La de hierro no se lava con jabón", message: "¿Cómo limpio la sartén sin arruinarla?" },
  { cue: "autobús nocturno", summary: "El último sale a la una y diez", message: "¿Todavía pasa el autobús nocturno por aquí?" },
  { cue: "cajón", summary: "Las pilas nuevas están junto a las tijeras", message: "Busca en el cajón de la cocina" },
  { cue: "pingüino", summary: "El disfraz de carnaval se guarda en el ático", message: "La maestra pidió un traje de pingüino" },
  { cue: "el balcón", summary: "Hay que impermeabilizar antes de las lluvias", message: "Se está filtrando agua por el balcón otra vez" },
  { cue: "colchón", summary: "La garantía dura diez años y el papel está en el archivero", message: "El colchón ya tiene un hueco en medio" },
  { cue: "la próxima semana en Mérida", summary: "El hotel tiene alberca y desayuno incluido", message: "Vamos a estar la próxima semana en Mérida con mis padres" },
  { cue: "el parking de la clínica", summary: "Cobran cinco dólares y no aceptan tarjeta", message: "Tengo que pagar el parking de la clínica again" },
  { cue: "mi sesión de Zoom", summary: "El link cambia cada primero de mes", message: "No puedo entrar a mi sesión de Zoom, help" },
  { cue: "el código del gate", summary: "Cambia en enero y lo manda la administración", message: "Se me olvidó el código del gate de mi mamá" },
  { cue: "crème brûlée", summary: "The torch is borrowed from the neighbour upstairs", message: "Can we make crème brûlée on Saturday?" },
  { cue: "Zoë", summary: "Prefers texts, never picks up a call", message: "How do I reach Zoë about the keys?" },
  { cue: "café Mercè", summary: "Their terrace opens at eight", message: "Let's meet at café Mercè before work" },
  { cue: "São Tomé", summary: "The cocoa came from Inês's stall", message: "I want more of that chocolate from São Tomé" },
  { cue: "instalación eléctrica", summary: "El cable rojo va al interruptor de afuera", message: "Falló la instalación eléctrica del patio" },
];

/** ñ and no other accent. */
export const WITH_ENYE: Exact[] = [
  { cue: "cumpleaños", summary: "Pastel de zanahoria para Ramiro, sin nueces", message: "¿Qué hacemos para el cumpleaños de Ramiro?" },
  { cue: "contraseña", summary: "Se guarda en el sobre sellado con la abogada", message: "No me acuerdo de la contraseña del correo" },
  { cue: "montaña rusa", summary: "Gael se marea y prefiere mirar desde abajo", message: "¿Nos subimos a la montaña rusa el domingo?" },
  { cue: "niñera", summary: "Paola cobra por noche y vive a dos cuadras", message: "Necesitamos una niñera para el viernes" },
  { cue: "piñata", summary: "La de estrella se compra en el mercado de Jamaica", message: "Falta comprar la piñata y los dulces" },
  { cue: "baño de visitas", summary: "La llave gotea y falta el empaque de media", message: "Hay que arreglar el baño de visitas" },
  { cue: "español para adultos", summary: "Cupo de doce personas, salen los horarios en marzo", message: "Mi vecina busca un curso de español para adultos" },
  { cue: "pañuelo rojo", summary: "Era del bisabuelo y no se presta", message: "¿Alguien vio el pañuelo rojo?" },
  { cue: "cabaña del lago", summary: "La renta incluye leña y dos kayaks", message: "¿Reservaste la cabaña del lago?" },
  { cue: "diseño del logo", summary: "Irene entrega tres versiones en vector", message: "Me gusta el diseño del logo que mandaron" },
  { cue: "Toño", summary: "Arregla computadoras los fines de semana", message: "Dile a Toño que la laptop no prende" },
  { cue: "Begoña", summary: "Alquila el piso de arriba desde febrero", message: "Begoña pregunta por el recibo del gas" },
  { cue: "compañera de cuarto", summary: "Estudia enfermería y madruga los martes", message: "Mi compañera de cuarto se queja del ruido" },
  { cue: "la señora del quiosco", summary: "Guarda el periódico hasta las once", message: "Le debo diez pesos a la señora del quiosco" },
  { cue: "daño del agua", summary: "El seguro mandó al perito con el expediente", message: "Hay que reportar el daño del agua" },
  { cue: "dueño del local", summary: "Vive en Puebla y contesta por correo", message: "El dueño del local quiere subir el alquiler" },
  { cue: "mañana de limpieza", summary: "A cada quien le toca un piso del edificio", message: "¿Quién viene a la mañana de limpieza?" },
  { cue: "empeño", summary: "El reloj se recupera pagando antes de junio", message: "Tengo que sacar el reloj del empeño" },
  { cue: "otoño", summary: "Las hojas del patio las recoge el municipio", message: "En otoño siempre se tapa la canaleta" },
  { cue: "jalapeños", summary: "Los de la abuela llevan zanahoria y laurel", message: "Quiero poner jalapeños en los tacos tonight" },
];

/** Japanese: the cue is inside the sentence, but Japanese writes no spaces, and
 *  a cue only matches whole words between spaces. Measured, not fixed here. */
export const JAPANESE: Exact[] = [
  { cue: "合鍵", summary: "管理人の村瀬さんが1本持っている", message: "合鍵を誰に渡したっけ" },
  { cue: "保育園", summary: "お迎えは6時まで、延長は電話で", message: "明日の保育園の準備をしよう" },
  { cue: "燃えないゴミ", summary: "第2と第4の水曜、朝8時まで", message: "燃えないゴミはいつ出すの" },
  { cue: "味噌", summary: "長野の叔父が毎年送ってくれる", message: "味噌がもうすぐなくなりそう" },
  { cue: "加湿器", summary: "水は毎日替えて、週末に洗う", message: "加湿器から変なにおいがする" },
  { cue: "町内会", summary: "会費は4月に集金、班長は小松さん", message: "町内会の集まりに行けない" },
  { cue: "着物", summary: "桐の箱にしまい、秋に風を通す", message: "姪の式に着物で行こうかな" },
  { cue: "ガス給湯器", summary: "2019年に交換、保証は10年", message: "ガス給湯器のエラーが消えない" },
  { cue: "定期券", summary: "区間は荻窪から大手町まで", message: "定期券をそろそろ買い直さないと" },
  { cue: "将棋", summary: "日曜に公民館で、相手は遠山さん", message: "今週も将棋を指しに行く" },
  { cue: "ベビーカー", summary: "従姉から借りた、秋に返す", message: "ベビーカーの車輪が外れた" },
  { cue: "網戸", summary: "北側の部屋だけ破れている", message: "網戸を張り替えたい" },
  { cue: "お好み焼き", summary: "山芋を多めに、豚は薄切りで", message: "今夜はお好み焼きにしよう" },
  { cue: "自治体の健診", summary: "予約は区のサイトから、6月に開始", message: "自治体の健診を申し込みたい" },
  { cue: "書道", summary: "筆は先生のお下がり、墨は奈良の店", message: "書道の道具はどこにある" },
];

/** Two words that differ only by an accent or a ñ and mean different things.
 *  Each side has a memory and a message that uses its own word. */
export interface Twins { marked: Exact; plain: Exact }
const t = (marked: [string, string, string], plain: [string, string, string]): Twins => ({
  marked: { cue: marked[0], summary: marked[1], message: marked[2] }, plain: { cue: plain[0], summary: plain[1], message: plain[2] },
});

export const ACCENT_TWINS: Twins[] = [
  t(["papá", "Le gusta el dominó y se duerme temprano", "Voy a visitar a mi papá el sábado"], ["papa", "La amarilla queda mejor para el puré", "¿Cuánto tarda en cocerse una papa?"]),
  t(["mamá", "Colecciona dedales de porcelana", "Le compré flores a mi mamá"], ["mama", "El estudio de rutina se pide en ayunas", "Me duele la mama izquierda desde ayer"]),
  t(["bebé", "Nace en noviembre y se llamará Lía", "El bebé ya duerme toda la noche"], ["bebe", "Rodrigo no toma nada con gas", "Él casi nunca bebe con la comida"]),
  t(["sábana", "La de rayas es para la cama grande", "Se rompió la sábana de rayas"], ["sabana", "El documental de leones dura dos horas", "Los elefantes cruzan la sabana en verano"]),
  t(["médico", "Atiende los miércoles sin cita", "El médico me mandó reposo"], ["medico", "Lleva registro de dosis para el caballo", "Yo mismo medico al caballo cuando se enferma"]),
  t(["inglés", "El examen se presenta en abril", "Me falta practicar inglés para la entrevista"], ["ingles", "La lesión del futbol tardó seis semanas", "Me duelen las ingles después de correr"]),
  t(["secretaría", "Abre de nueve a dos y pide copia doble", "Entregué los papeles en la secretaría"], ["secretaria", "Se llama Nuria y cambia las citas", "La secretaria no contesta el correo"]),
  t(["hábito", "Leer veinte minutos antes de dormir", "Quiero dejar el hábito de comer tarde"], ["habito", "Departamento interior con vista al pozo", "Habito en este edificio desde 2011"]),
  t(["cálculo", "El profesor sube las series los lunes", "Reprobé cálculo el semestre pasado"], ["calculo", "Doscientas personas en el salón grande", "Calculo que llegan a las ocho"]),
  t(["límite", "La tarjeta azul solo permite compras chicas", "Ya llegué al límite de la tarjeta"], ["limite", "Que la reja no estorbe al vecino", "Ojalá el ruido se limite al fin de semana"]),
  t(["público", "Las gradas de la derecha tienen sombra", "El público aplaudió de pie"], ["publico", "El blog sale los jueves con dos fotos", "Mañana publico las fotos del viaje"]),
  t(["término", "La carne la pide casi cruda", "No entiendo ese término legal"], ["termino", "La maratón de series con Olivia", "Si termino temprano te llamo"]),
  t(["ánimo", "Las cartas de Elisa están en la lata", "Hoy no tengo ánimo de salir"], ["animo", "Grupo de porristas los domingos", "Siempre animo a mi equipo desde la banca"]),
  t(["depósito", "El casero lo devuelve en treinta días", "¿Ya regresaron el depósito del departamento?"], ["deposito", "La sucursal de la esquina cierra a las tres", "Hoy deposito el cheque de Iván"]),
  t(["práctica", "Cancha techada, llevar dos balones", "La práctica se canceló por lluvia"], ["practica", "Trombón en la cochera para no molestar", "Mi hermano practica todos los días"]),
  t(["número", "Terminación 88 y es de prepago", "Cambié de número la semana pasada"], ["numero", "Las cajas del ático van con etiqueta", "Yo numero las cajas y tú las cargas"]),
  t(["tráfico", "Por el puente viejo se ahorra media hora", "Hay mucho tráfico en la autopista"], ["trafico", "Intercambio de estampas con el club", "Yo trafico con estampas repetidas, no con dinero"]),
  t(["capítulo", "Quedamos en la boda de los gemelos", "Me quedé en el capítulo doce"], ["capitulo", "En ajedrez aguanta hasta el final", "Yo nunca capitulo ante una apuesta"]),
  t(["pérdida", "El inventario de marzo no cuadra", "Reportaron una pérdida en el almacén"], ["perdida", "La tortuga aparece debajo del lavadero", "Andaba perdida buscando la calle"]),
  t(["líquido", "El de frenos se revisa cada verano", "Se derramó un líquido en el piso"], ["liquido", "Tres pagos y se acaba la moto", "Este mes liquido la deuda de la moto"]),
];

export const ENYE_TWINS: Twins[] = [
  t(["año", "Meta: aprender a nadar de espalda", "Este año quiero aprender a nadar"], ["ano", "La pomada se guarda en el botiquín", "Tengo una molestia en el ano"]),
  t(["caña", "La de pescar se dobla en tres partes", "Se me rompió la caña en el muelle"], ["cana", "El tinte castaño es el número cinco", "Me salió otra cana en la barba"]),
  t(["campaña", "Los volantes los imprime Lucio", "La campaña empieza el lunes"], ["campana", "Suena cada hora y despierta al perro", "La campana de la iglesia suena muy fuerte"]),
  t(["peña", "Boletos con Fermín, noche de boleros", "Vamos a la peña a oír música en vivo"], ["pena", "Lloró con la película del faro", "Me da pena pedir otro favor"]),
  t(["moño", "El regalo grande lleva listón dorado", "Ponle un moño al regalo"], ["mono", "El de peluche se llama Banano", "El mono del zoológico robó unos lentes"]),
  t(["cuña", "La puerta del taller se cierra con el viento", "Necesito una cuña para la puerta"], ["cuna", "Se arma con ocho tornillos y una llave", "Estamos pintando la cuna de blanco"]),
  t(["soñar", "Libreta azul junto a la cama", "Volví a soñar con la casa de la playa"], ["sonar", "La alarma del coche tiene un falso contacto", "El timbre no deja de sonar"]),
  t(["ordeñar", "Las cabras de la finca, a las cinco", "Aprendí a ordeñar cabras en la granja"], ["ordenar", "Los libros van por color, no por autor", "Tengo que ordenar el librero"]),
  t(["seña", "Pulgar arriba quiere decir que ya cobró", "Hazme una seña cuando estés lista"], ["sena", "Paseo en barco con descuento los lunes", "Caminamos junto al Sena en París"]),
  t(["pañal", "Talla tres, los del paquete verde", "Hay que cambiarle el pañal"], ["panal", "Las abejas están en el poste de la entrada", "Encontraron un panal en el techo"]),
  t(["tiña", "El gato se queda aislado diez días", "El veterinario dijo que es tiña"], ["tina", "El tapón nuevo es de hule negro", "Quiero llenar la tina con agua caliente"]),
  t(["maña", "La cerradura abre levantando la manija", "Esa puerta tiene su maña para abrir"], ["mana", "El juego de cartas con Teo y Alma", "El agua mana de la roca todo el tiempo"]),
  t(["caño", "La bomba grande está con el vecino", "Se tapó el caño de la azotea"], ["cano", "Retrato del tío Eusebio en la sala", "Mi tío ya tiene el pelo cano"]),
  t(["cañón", "Sendero de seis horas, llevar agua", "Queremos bajar al cañón a pie"], ["canon", "Copias a color para el contrato", "El canon por la licencia subió este trimestre"]),
  t(["doña", "Vive en el primer piso y riega las macetas", "Pregúntale a doña Carmela por la llave"], ["dona", "La de canela se acaba antes de las ocho", "Se me antojó una dona con el café"]),
  t(["puño", "La camisa gris perdió un botón", "Se manchó el puño de la camisa"], ["puno", "El tren al altiplano sale a las siete", "Volamos a Puno para ver el lago Titicaca"]),
  t(["leña", "Dos cargas bastan para enero", "Hace falta leña para la chimenea"], ["lena", "Toca el chelo y vive en Bremen", "Lena me escribió desde Alemania"]),
  t(["niño", "La merienda es a las cinco y media", "El niño no quiere entrar a la escuela"], ["nino", "Hace la mejor pizza del barrio", "Nino abrió otra pizzería en el centro"]),
  t(["montaña", "Botas nuevas y bloqueador", "Este fin de semana subimos la montaña"], ["montana", "La abuela de Kyle cría bisontes allá", "Kyle se muda a Montana en mayo"]),
  t(["araña", "La grande vive detrás del calentador", "Hay una araña en la regadera"], ["arana", "El notario pide dos identificaciones", "El licenciado Arana revisa el contrato"]),
];

/** Messages that should wake nothing in an account that holds the concepts
 *  above: other topics, and near misses that share a word with one of them. */
export const QUIET: Record<Lang, string[]> = {
  en: [
    "how do I convert a pdf into a spreadsheet", "what's the boiling point of ethanol", "the queen wore a crown at the parade", "explain how black holes form",
    "translate good morning into Italian", "who won the world cup in 1998", "the printer invented by Gutenberg changed Europe", "write a limerick about a snail",
    "a chain of hotels is hiring receptionists", "what does habeas corpus mean", "the lake effect makes winters snowier in Buffalo", "how many ounces are in a gallon",
    "strings in JavaScript are immutable", "what's a good name for a podcast", "define photosynthesis in one line",
  ],
  es: [
    "¿Cómo convierto un pdf en una hoja de cálculo?", "¿Cuál es el punto de ebullición del etanol?", "La reina llevó una corona en el desfile", "Explícame cómo se forman los agujeros negros",
    "¿Cómo se dice buenos días en italiano?", "¿Quién ganó el mundial de 1998?", "La imprenta de Gutenberg cambió Europa", "Escribe un poema cómico sobre un caracol",
    "Una cadena de hoteles está contratando recepcionistas", "¿Qué significa hábeas corpus?", "El efecto lago hace más nevados los inviernos en Búfalo", "¿Cuántas onzas hay en un galón?",
    "Las cadenas de texto en JavaScript son inmutables", "¿Qué sería un buen nombre para un pódcast?", "Define la fotosíntesis en una línea",
  ],
  sg: [
    "¿Cómo convierto un pdf into a spreadsheet?", "¿Cuál es el boiling point del etanol?", "La queen llevó una crown en el desfile", "Explícame cómo se forman los black holes",
    "¿Cómo se dice good morning en italiano?", "¿Quién ganó el World Cup de 1998?", "El printing press cambió Europa", "Escribe un limerick cómico sobre un caracol",
    "Una hotel chain está hiring recepcionistas", "¿Qué significa habeas corpus in plain words?", "El lake effect hace los winters más fríos en Buffalo", "¿Cuántas ounces hay en un galón?",
    "Los strings en JavaScript son inmutables", "¿Qué sería un good name para un pódcast?", "Define la photosynthesis en una línea",
  ],
  ja: [
    "PDFを表計算シートに変換するには？", "エタノールの沸点は何度？", "女王はパレードで王冠をかぶっていた", "ブラックホールのでき方を説明して",
    "おはようをイタリア語で言うと？", "1998年のワールドカップで優勝した国は？", "グーテンベルクの印刷機はヨーロッパを変えた", "かたつむりの面白い詩を書いて",
    "ホテルチェーンが受付係を募集している", "人身保護令状とはどういう意味？", "湖の影響でバッファローの冬は雪が多い", "1ガロンは何オンス？",
    "JavaScriptの文字列は変更できない", "ポッドキャストのいい名前を考えて", "光合成を一行で定義して",
  ],
};

/** The rest of the account: memories with nothing to do with any case. */
export const FILLER: { summary: string; cues: string[] }[] = [
  ...RECALL_CASES.map(c => ({ summary: c.summary, cues: c.cues })),
  ...[...DREAM_CASES.related.slice(4).flat(), ...DREAM_CASES.duplicate.map(p => p[0]), ...DREAM_CASES.nearMiss.flat(), ...DREAM_CASES.alone]
    .filter(s => !/^Working on a warehouse|^Training for a half|^The router/.test(s)).map(summary => ({ summary, cues: [] })),
];
