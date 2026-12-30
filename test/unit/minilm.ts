// The built-in model's own vectors for a few made-up texts, so that tests
// without the model see what it really does with Spanish. One signed byte a
// number, made with it in CI; close to the real ones to about 0.005.
import vectors from "./fixtures/minilm-vectors.json" with { type: "json" };

/** In the way an app would send it: a summary, cues in English, one in Spanish. */
export const MEMORIES = [
  { summary: "The snow tires are stored at Bellweather Garage until November", en: ["snow tires", "winter wheels", "tire storage"], es: "nieve en las llantas" },
  { summary: "Daughter Ines's science project on volcanoes is due February 8", en: ["volcano project", "science homework", "Ines's model"], es: "proyecto de ciencias" },
  { summary: "leaky roof", en: ["dripping faucet", "kitchen sink"], es: "plomero del bano" },
  { summary: "Haircuts with Benito every five weeks, number three on the sides", en: ["haircut", "Benito the barber", "beard trim"], es: "corte de pelo" },
  { summary: "Choir rehearsal moved to the chapel, Wednesdays at seven", en: ["choir rehearsal", "Wednesday at the chapel", "choir practice"], es: "ensayo del coro" },
  { summary: "running shoes", en: ["running routine", "half marathon"], es: "correr en la manana" },
  { summary: "moving boxes", en: ["moved away", "relocating to California"], es: "se fue de la ciudad" },
  { summary: "funeral", en: ["death in the family", "losing grandma"], es: "murio mi abuelo" },
  { summary: "getting promoted", en: ["CV advice", "leaving the company"], es: "entrevista de trabajo" },
];
/** Off topic. The first five are the ones a reviewer got past the first guard. */
export const GREETINGS = ["buenos dias", "buenas noches", "buenas tardes", "hasta pronto", "buen viaje"];
export const FOREIGN = [...GREETINGS, "hola", "gracias", "muchas gracias", "que tal", "como estas", "hasta luego", "nos vemos", "adios", "feliz ano", "listo", "vale", "que risa", "cuentame algo interesante", "que hora es", "tengo sueno",
  "estoy aburrido", "recomiendame una pelicula", "bro que onda", "ok pues vamos", "estoy super tired", "bom dia", "obrigado", "bonsoir", "merci beaucoup", "buonanotte", "danke", "おはよう", "谢谢", "спасибо", "شكرا"];
export const ENGLISH = ["he started jogging", "he left town", "résumé help", "he passed away", "he died last year", "he quit", "my son is sick", "no wifi", "good morning", "thanks", "tell me a joke", "me and Sam broke up", "come home early",
  "Los Angeles flight", "El Paso office", "café reopening", "karaoke", "gym membership", "promo at work", "snow tires", "lost keys", "tooth hurts", "bedtime story"];

const decode = (s: string) => { const v = Array.from(new Int8Array(new Uint8Array(Buffer.from(s, "base64")).buffer)), n = Math.hypot(...v); return v.map(x => x / n); };
const known = new Map(Object.entries(vectors as Record<string, string>).map(([t, s]) => [t, decode(s)]));
export function vectorOf(text: string): number[] {
  const v = known.get(text);
  if (!v) throw new Error(`no vector here for "${text}"`);
  return v;
}
