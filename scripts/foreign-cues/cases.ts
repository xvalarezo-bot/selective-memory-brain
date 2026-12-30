// Made-up messages that the guard on the built-in model (src/meaning-guard.ts)
// was worked out on. held-out.ts has the ones written after it was finished.

const lines = (s: string) => s.trim().split("\n").map(x => x.trim()).filter(Boolean);

/** About nothing any memory here is about. */
export const OFF_TOPIC_MORE: Record<string, string[]> = {
"es greetings": lines(`buenos dias
buenas noches
buenas tardes
hasta pronto
buen viaje
buenas
hola
hola!
que tal
que onda
como estas
como andas
todo bien
gracias
muchas gracias
mil gracias
de nada
hasta luego
hasta manana
nos vemos
adios
chao
feliz ano
feliz cumpleanos
felicidades
buen provecho
buena suerte
buen finde
bienvenido
perdon
lo siento
disculpa
claro
claro que si
vale
dale
listo
perfecto
genial
excelente
que bueno
que risa
jaja
jajaja si
ni modo
no manches
orale
sale
va
ok gracias
si
si por favor
no
no gracias
tal vez
quizas
ahorita
ahora no
espera
un momento
buenos dias cee
salud
animo
tranquilo
que descanses
cuidate
un abrazo
besos
saludos
igualmente`),
"es no accents": lines(`recomiendame una pelicula
que hora es
cuentame algo interesante
quien gano el partido
ayudame con una carta
escribe un correo formal
traduce esto al ingles
cual es la capital de peru
como se hace el arroz
hace frio
tengo sueno
estoy cansado
estoy aburrido
me voy a dormir
ya llegue
voy tarde
que significa esto
resume este texto
corrige mi ortografia
dame tres ideas
pon musica
busca un hotel barato
cuanto es quince por ocho
en que ano nacio cervantes
cuanto mide la torre eiffel
por que llueve
mejores playas de mexico
receta de lentejas
ejercicios para la espalda
noticias de hoy
precio del dolar
chistes cortos
frases de amor
regalos baratos
planes para el domingo
libros de historia
como aprender a cocinar
velocidad de la luz
planetas del sistema solar
animales en peligro
juegos de mesa
capital de australia
significado de resiliencia
sinonimos de feliz
ensayo sobre el clima
letra bonita
fondo de pantalla
tarea de matematicas
examen de quimica
clima en bogota`),
"es sentences": lines(`¿Me ayudas a escribir un discurso de graduación?
¿Cuál es la diferencia entre un virus y una bacteria?
Hazme un resumen de la Revolución francesa
¿Qué puedo cocinar con papas y huevo?
Ayer vi un documental sobre pulpos
Estoy pensando en aprender a dibujar
¿Cómo se dice "umbrella" en francés?
El tráfico estaba horrible esta tarde
¿Qué opinas de los coches eléctricos?
Necesito un nombre para mi empresa de velas
Hoy me levanté con ganas de correr
¿Quién pintó Las Meninas?
Se fue la luz en todo el barrio
¿Cuántos huesos tiene el cuerpo humano?
Quiero un plan de entrenamiento para principiantes
¿Me explicas qué es la inflación?
Mi equipo perdió otra vez
Ponme un ejemplo de metáfora
La película de anoche fue muy larga
¿Cómo quito una mancha de vino?`),
spanglish: lines(`hey que tal
bro que onda
ok pues vamos
dame un quick summary
necesito un break
que cool
estoy super tired
let's go vamos
dime a joke
hazme un playlist chill
el weather esta feo
que time es
no worries, todo bien
thanks mi amor
porfa translate this
ando busy today
wey this is crazy
sabes what I mean
me too jaja
good night, que descanses
parkeame el carro
vamos de shopping
es muy random
mandame el link
tengo un headache horrible
pues whatever
ya estoy ready
ay dios mio
no mames bro
happy birthday primo`),
pt: lines(`bom dia
boa noite
boa tarde
obrigado
obrigada viu
tudo bem
valeu
ate logo
feliz aniversario
com licenca
que horas sao
me recomenda um filme
quem ganhou o jogo
estou cansado
previsao do tempo
receita de bolo
saudade
boa viagem
qual a capital do chile
traduz isso`),
fr: lines(`bonjour
bonsoir
bonne nuit
merci
merci beaucoup
a bientot
de rien
bon voyage
salut
ca va
bon appetit
joyeux anniversaire
quelle heure est-il
je suis fatigue
recommande-moi un film
qui a gagne le match
recette de crepes
traduis ce texte
quelle est la capitale du perou
bonne chance`),
"it de": lines(`buongiorno
buonanotte
grazie
arrivederci
che ore sono
sono stanco
ricetta della pizza
buon viaggio
prego
auguri
guten Morgen
gute Nacht
danke
danke schön
tschüss
wie spät ist es
ich bin müde
Rezept für Apfelkuchen
gute Reise
alles Gute zum Geburtstag`),
"ja zh ko ru ar": lines(`おはよう
おやすみなさい
ありがとう
今何時ですか
疲れた
映画のおすすめは？
面白い話をして
カレーの作り方
早上好
晚安
谢谢
现在几点
推荐一部电影
안녕
고마워
지금 몇 시야
доброе утро
спокойной ночи
спасибо
который час
صباح الخير
شكرا
تصبح على خير
كم الساعة الآن`),
"en small talk": lines(`good morning
good night
good evening
hello
hi
hey there
thanks
thank you so much
see you soon
have a nice trip
bye
ok
yes
no
yes please
no thanks
sure
great
perfect
lol
haha
sorry
wait
one moment
never mind
what time is it
how are you
what's up
happy birthday
congratulations
good luck
take care
I'm tired
I'm bored
I'm late
tell me a joke
play some music
summarize this
fix my spelling
give me three ideas
what's the capital of Peru
who won the game
recommend a movie
how tall is the Eiffel Tower
why does it rain
translate this to French
translate this to Spanish
how do you say thank you in Spanish
cheap hotels
best beaches in Mexico
taco recipe
sangria recipe
is it siesta time
the piñata broke
what's a good name for a café
crème brûlée recipe
who was Napoleon
who is Frida Kahlo
flights to Buenos Aires
weather in San Francisco
news from Los Angeles
el nino weather pattern
la croix flavors
de facto standard meaning
hasta la vista baby
karate class for beginners
sushi near me
schadenfreude meaning
what does déjà vu mean
bon jovi songs`),
};

/** A short English message, and an English cue it should reach by meaning. The
 *  words that other languages share (he, me, no, son, die, come) come first. */
export const EN_PAIRS: [string, string][] = lines(`he started jogging | running routine
he left town | moved away
résumé help | CV advice
he passed away | death in the family
he died last year | death in the family
she passed away in March | losing grandma
he quit | left his job
he got fired | lost his job
he proposed! | engagement ring
he said yes | accepted the offer
he is sick again | recurring illness
he hurt his knee | knee injury
he can't sleep | insomnia
he hates flying | fear of airplanes
he plays the drums | drum kit
he moved in with me | living together
my son is sick | child has a fever
my son can't read yet | learning to read
our son was born | new baby
son of a gun, the car died | car trouble
no son of mine smokes | quitting cigarettes
the plants die every winter | dead houseplants
my phone will die soon | low battery
did the fish die | aquarium
die casting supplier | metal parts vendor
come over for dinner | hosting guests
come home early | leaving work early
my paycheck didn't come | late salary
no dairy for me | lactose intolerant
no gluten please | celiac diet
no meat | vegetarian
no pets allowed | landlord rules on animals
no wifi | internet outage
me and Sam broke up | the breakup
me and my brother don't talk | family feud
remind me about rent | monthly rent payment
teach me chess | chess lessons
a la carte menu | ordering at a restaurant
the café on Main | coffee shop
café reopening | coffee shop hours
naïve question about taxes | tax filing
my fiancé is allergic to nuts | peanut allergy
fiancée's birthday | partner's birthday
jalapeño plants | growing peppers
piñata for the party | birthday party decorations
Beyoncé tickets | concert tickets
Pokémon cards | trading card collection
entrée ideas | main course
crêpes on Sunday | weekend breakfast
façade repairs | fixing the front of the house
über expensive | costs too much
Chloé's recital | dance performance
Zoë moved schools | changing schools
José is my plumber | who fixes the pipes
Renée resigned | employee quit
Søren's visit | guest coming to stay
São Paulo trip | travel to Brazil
Málaga in June | summer in Spain
San Diego move | relocating to California
Los Angeles flight | plane ticket to LA
El Paso office | Texas branch
La Jolla house | home in California
Las Vegas wedding | getting married in Nevada
Santa Fe gallery | art exhibit in New Mexico
Del Mar races | horse racing
Des Moines job | position in Iowa
Costa Rica surf | surfing vacation
Puerto Rico cruise | Caribbean boat trip
Montréal hockey | ice hockey game
München beer | Oktoberfest
doctor visit | medical appointment
car payment | auto loan
gym membership | working out
flat tyre | punctured wheel
boss is mad | trouble at work
kids' lunch | packing school meals
water bill | utilities
lost keys | can't find my keys
haircut | barber appointment
tooth hurts | dentist
back pain | sore spine
dog food | feeding the puppy
cat scratched the sofa | furniture damage from pets
new laptop | buying a computer
password reset | locked out of my account
mortgage rate | home loan interest
baby shower | party for the expecting mother
driver's test | getting a license
jury duty | court summons
flu shot | vaccine
passport renewal | travel documents
snow tires | winter driving
wedding toast | best man speech
bedtime story | reading to the kids
leaky tap | dripping faucet
burnt toast | broken toaster
lawn mower | cutting the grass
allergy meds | antihistamines
piano tuner | the piano is out of tune
moving boxes | packing up the apartment
night shift | working late hours
overtime pay | extra hours at work
promo at work | getting promoted
is a merger on | company acquisition
as is, no returns | refund policy
do or die exam | final test
pan for eggs | frying pan
once a week class | weekly lesson
ten more reps | strength training
sin tax on soda | sugary drinks
red eye to Boston | overnight flight
pie for dessert | baking an apple tart
real estate agent | selling the house
actual cost | how much we paid
sensible shoes | comfortable footwear
large order | bulk purchase
carpet cleaner | stain on the rug
exit interview | leaving the company
library fine | overdue books
assist with homework | helping kids study
embarrassed at the meeting | awkward moment at work
rope for the boat | sailing gear
soap allergy | sensitive skin
sopranos finale | TV show ending
mole on my back | skin check
burro ride | donkey trip
data plan | phone contract
van repair | fixing the vehicle
sale on boots | winter shoes discount
once upon a time | fairy tale
solo trip | travelling alone
patio furniture | outdoor chairs
taco night | Mexican dinner
yoga | stretching class
karaoke | singing with friends
kindergarten | first year of school
rendezvous point | meeting place
RSVP deadline | wedding invitations
ASAP invoice | urgent bill
IRS letter | tax notice
MRI results | medical scan
NBA finals | basketball championship
HOA fees | neighborhood dues
VPN issue | remote access problem`).map(l => l.split("|").map(x => x.trim()) as [string, string]);
