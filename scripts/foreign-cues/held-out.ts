// Written after the guard was finished, and never used to work it out: the
// direction, its texts and the threshold stood before the first line of this
// file did (see the commits). Made up, like everything here.

const lines = (s: string) => s.trim().split("\n").map(x => x.trim()).filter(Boolean);

/** Memories in English, each with three cues in English and one in another
 *  language, as the instructions ask: summary | three cues | the other cue. */
export const MEMORIES = lines(`
The dishwasher leaks when it runs the heavy cycle | puddle under the dishwasher; heavy cycle; kitchen floor is wet | el lavaplatos gotea
Rosa from accounting retires on May 30 | Rosa's farewell; retirement card; last day in accounting | se jubila Rosa
Swears by the ferry instead of the bridge on Mondays | Monday commute; taking the ferry; bridge traffic | me voy en ferry
The twins start at Hillcrest Middle School in the fall | new school for the twins; Hillcrest; sixth grade | la secundaria de los gemelos
Keeps the generator fuel in the blue shed | generator fuel; blue shed; what to do in a blackout | gasolina del generador
Wants the eulogy to mention Grandpa's harmonica | Grandpa's harmonica; what to say at the service; the eulogy | la armonica del abuelo
Cannot stand cilantro | no cilantro; tastes like soap; taco order | sin cilantro
The lease on the van ends in October with 9,000 miles left | van lease; mileage left; giving the van back | se acaba el lease de la van
Ordered the wrong size of brake pads twice | brake pads; wrong part again; fixing the brakes | balatas equivocadas
Marta, the night nurse, prefers texts to calls | Marta the nurse; text, don't call; night nurse | la enfermera de noche
The pumpkin bread needs twenty more minutes than the recipe says | pumpkin bread; baking time; still raw in the middle | pan de calabaza
Got a rash from the new detergent | itchy skin; new detergent; rash on my arms | me salio sarpullido
The choir sings the Fauré on December 12 | December concert; Fauré; choir dates | concierto de diciembre
Son Eli is saving for a skateboard | Eli's savings; skateboard; allowance money | la patineta de Eli
Uses the side entrance because the front lock sticks | front lock sticks; side entrance; locksmith | la cerradura se traba
Parents' fiftieth anniversary party is at the lake | fifty years married; party at the lake; Mom and Dad's big day | bodas de oro
The accountant wants receipts by the third of each month | receipts for the accountant; third of the month; bookkeeping | recibos para el contador
Moved the standup to 9:45 | standup time; quarter to ten; daily team call | cambiaron la junta diaria
Lost the ring down the drain at the cabin | ring down the drain; the cabin sink; lost jewelry | se me cayo el anillo
Trains for a triathlon with Coach Dana | triathlon; Coach Dana; swim, bike, run | entreno con Dana
The basement smells damp after heavy rain | damp basement; smell after rain; dehumidifier | huele a humedad
Uncle Ravi's knee replacement is on the 19th | Ravi's knee; surgery on the 19th; hospital ride | operan al tio
Prefers paper boarding passes | boarding pass; print my ticket; airport habits | el boleto impreso
The hamster escaped behind the dryer | runaway hamster; behind the dryer; small pet | se escapo el hamster
Selling the drum kit for 300 | drum kit for sale; three hundred bucks; clearing the garage | vendo la bateria
The Wi-Fi drops whenever the microwave is on | internet cuts out; microwave; weak signal upstairs | se cae el internet
Learned to weld from a neighbor in Tulsa | welding; Tulsa neighbor; metal work | aprendi a soldar
Reading group picked a book about whales | reading group; whales; next month's book | el libro de las ballenas
The parade closes Main Street on the Fourth | parade; street closure; Fourth of July | cierran la calle
Has a standing tee time at 7 on Sundays | tee time; golf on Sunday; seven sharp | juego golf temprano
Our stroller was recalled | stroller recall; baby gear; faulty wheel | retiraron la carriola
Painted the nursery light green | nursery color; light green; the baby's room | el cuarto del bebe
The interpreter charges by the hour | interpreter fee; hourly rate; court date | cobra por hora
Grandma's quilt is at the cleaner on Fifth | Grandma's quilt; cleaner on Fifth; pick up the blanket | la colcha de la abuela
Quit the bowling league in March | bowling league; quit in March; Thursday nights free | deje el boliche
The orthodontist says two more years of braces | braces; orthodontist; two more years | aparelho nos dentes
The bakery wants the order by Wednesday | cake order; bakery deadline; by Wednesday | commande chez le boulanger
The tenants upstairs play loud music at night | noisy tenants; music at midnight; call the manager | laute Nachbarn oben
Plays shogi online with a friend in Osaka | shogi; friend in Osaka; online game | 大阪の友達と将棋
The sauna at the club is closed until June | sauna closed; the club; until June | la sauna è chiusa
`).map(l => { const [summary, en, other] = l.split("|").map(x => x.trim()); return { summary, cues: en.split(";").map(x => x.trim()), other }; });

/** Memories saved by someone who writes in Spanish: every cue in Spanish. */
export const SPANISH_MEMORIES = lines(`
La lavadora hace ruido al centrifugar | ruido en la lavadora; el centrifugado; llamar al tecnico | what is that noise from the laundry room | por que suena tan feo cuando lavo ropa
Mi hermana Pilar llega el sabado en tren | llega Pilar; el tren del sabado; recogerla en la estacion | when does my sister get here | a que hora voy por mi hermana
El jefe quiere el informe antes del jueves | el informe; antes del jueves; lo que pidio el jefe | what does my boss need this week | que tenia que entregar en el trabajo
Soy alérgico a los mariscos | nada de mariscos; camarones; me hincho con el marisco | can I eat shrimp | puedo pedir paella
El gato toma su medicina a las ocho | medicina del gato; a las ocho; gotas del gato | when do I give the cat his drops | a que hora le toca al michi
Cambiaron la cerradura de la oficina | cerradura nueva; llave de la oficina; no abre la puerta | my key doesn't work at the office | no puedo entrar al trabajo
Prefiero el asiento junto a la ventana | junto a la ventana; mi asiento; lugar en el avion | book my seat on the plane | reservame el vuelo
La boda de Lucía es en la hacienda | boda de Lucía; la hacienda; que me pongo | where is the wedding | a donde es la fiesta de los novios
Estoy aprendiendo a tocar el acordeón | el acordeon; clases de musica; practicar en la tarde | my music practice | que instrumento toco
El mecánico cobra doscientos por los frenos | los frenos; doscientos; el mecanico | how much to fix the brakes | cuanto me va a salir el carro
`).map(l => { const [summary, cues, en, es] = l.split("|").map(x => x.trim()); return { summary, cues: cues.split(";").map(x => x.trim()), en, es }; });

/** About none of these memories. */
export const OFF_TOPIC: Record<string, string[]> = {
  "Spanish, short": lines(`
buenas a todos
muy buenas
que hubo
que tranza
como te va
como amaneciste
que descanses mucho
hasta la proxima
nos vemos al rato
al rato
te cuidas
gracias por todo
te lo agradezco
con permiso
no pasa nada
no te preocupes
que pena
que lindo
que asco
que rollo
que flojera
que calor
me muero de risa
no lo se
ni idea
puede ser
depende
obvio
por supuesto
para nada
de acuerdo
en serio
no me digas
a poco
ya vas
ya quedo
ya entendi
no entiendo
otra vez
mas despacio
felices fiestas
prospero ano
que te mejores
mi mas sentido pesame
mucha suerte
con cuidado
buen fin
feliz domingo
hola guapo
oye tu`),
  "Spanish, no accents": lines(`
quien invento el telefono
que es la fotosintesis
cuantos planetas hay
dime un trabalenguas
como se escribe hacer
capital de noruega
dame un sinonimo de rapido
cuentame una historia de miedo
cuanto dura un partido de futbol
que significa mi sueno
hazme reir
escribe un haiku
pasame la receta del mole
que serie me recomiendas
convierte cien dolares a pesos
que dia cae pascua
donde queda bolivia
quien escribio don quijote
resumen de romeo y julieta
como hago una tabla en excel
ponle titulo a este texto
que diferencia hay entre clima y tiempo
cuantas calorias tiene un aguacate
como se juega domino
por que bostezamos`),
  Spanglish: lines(`
que hubo dude
ok bye, cuidate
super cool, gracias
i'm so cansado
vamos a hacer brainstorm
give me un segundo
esta raining otra vez
necesito un nap
el movie estuvo boring
dame feedback porfa
text me al rato
que weird
todo good
nice, muchas gracias
write it en espanol please
me siento sad
let's hacer un plan
eso es fake news
estoy on fire
happy new year a todos`),
  "French, Portuguese, Italian, German": lines(`
coucou
a demain
bonne journee
pas de probleme
je t'aime
quel jour sommes-nous
raconte une histoire
c'est combien
joyeux noel
desole
fala serio
ate amanha
bom fim de semana
que legal
me ajuda aqui
quanto custa
conta uma historia
nao entendi
feliz natal
desculpa
ci vediamo dopo
buona fortuna
non capisco
che bello
dimmi una storia
buon compleanno
va bene
guten Tag
bis morgen
kein Problem
schönes Wochenende
erzähl eine Geschichte
frohe Weihnachten
entschuldigung
wie bitte
viel Glück`),
  "other scripts": lines(`
お疲れ様です
またね
すみません
面白いね
何か歌って
東京の人口は
没关系
周末愉快
讲个故事
生日快乐
미안해요
잘 자요
재미있는 얘기 해줘
生日
как дела
до свидания
расскажи историю
с днём рождения
مساء الخير
احك لي قصة`),
};

/** An English message | an English cue that should be as close to it as on main.
 *  Many have a word other languages share, an accent or a foreign name. */
export const ENGLISH_PAIRS: [string, string][] = lines(`
he got married | wedding news
he is moving to Ohio | relocating to the Midwest
he lost his wallet | stolen credit cards
he can't hear well | hearing aid
he snores | trouble sleeping next to my husband
he retired last week | end of his career
he works nights | night shift schedule
did he call back | missed phone call
he and I argued | fight with my husband
he broke his arm | arm in a cast
me and the kids are home | staying in with the children
call me a cab | need a ride
help me pack | getting ready for the trip
let me sleep | need more rest
no sugar please | cutting out sweets
no parking there | where to leave the car
no signal at home | bad cell reception
no more meetings | too many calls at work
my son swims | kids' swimming lessons
our son graduates in June | graduation ceremony
son needs braces | orthodontist for the kid
the roses will die | wilted flowers
die hard fan | huge supporter of the team
where did the engine die | car broke down
come to the barbecue | cookout invitation
come rain or shine | the event is outdoors
snow may come tonight | winter storm warning
pan fried fish | cooking salmon
sin of pride | sermon at church
once we land | after the flight arrives
sale of the house | selling our home
red car | the vehicle is crimson
a real pain | such an annoyance
van for the move | rental truck
do the dishes | washing up after dinner
son in law | daughter's husband
résumé tips | how to write a CV
exposé on the mayor | investigative news story
the maître d' was rude | bad service at the restaurant
café closes at five | when the coffee shop shuts
naïve investor | beginner in the stock market
soufflé fell | failed dessert
jalapeño poppers | spicy appetizer
crème de menthe | mint liqueur
my fiancé is late | waiting for my partner
Björk concert | seeing a singer live
Señor Lopez called | voicemail from the client
Ibáñez case | the lawsuit
Dr. Müller's office | doctor's appointment
Lucía is allergic to cats | pet allergy
Thiago scored twice | soccer goals
Mei's piano recital | music performance
Giovanni fixed the sink | plumbing repair
Tía Carmen's soup | aunt's cooking
San Jose commute | driving to work in California
Los Gatos dentist | dental checkup
El Segundo job | work near Los Angeles
Monterrey factory | manufacturing plant in Mexico
Montreal in winter | cold trip to Canada
Rio next summer | vacation in Brazil
Oslo layover | stopover in Norway
nada surf tickets | band concert
vegan burrito | plant based Mexican food
espresso machine broke | coffee maker repair
sushi for two | Japanese takeout
karate tournament | martial arts competition
salsa night | Latin dancing
piñata candy | sweets for the kids' party
sauna after gym | relaxing in the heat
tsunami warning | ocean wave danger
credit score | loan approval
gas bill | heating costs
bad knee | joint pain
eye doctor | vision test
late fee | penalty for paying after the due date
new boss | change of manager
lost luggage | airline misplaced my bag
flat battery | car won't start
baby teeth | toddler dental care
rent went up | landlord raised the price
broken window | glass repair
sore throat | cold and cough
school closed | snow day
job offer | new position
dog bite | animal attack
used car | second-hand vehicle
first aid | treating a cut
long line at the DMV | waiting to renew my license
CPR class | emergency training
ETA on the package | when will the delivery arrive
FYI the printer is down | office equipment not working
PTO request | asking for days off
WWII museum | history exhibit
`).map(l => l.split("|").map(x => x.trim()) as [string, string]);
