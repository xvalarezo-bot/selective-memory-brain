// Temporary: texts whose MiniLM vectors CI prints once, to work out the guard. Made up.
const L = (s: string) => s.trim().split("\n").map(x => x.trim()).filter(Boolean);
export const PROBES: Record<string, string[]> = {
es: L(`hola cómo estás
buenos días a todos
muchas gracias por todo
no sé qué hacer hoy
quiero comer algo rico
dónde está la estación
mañana hablamos con calma
me gusta mucho esta canción
cuánto cuesta este coche
explícame cómo funciona esto
qué tiempo hace hoy
necesito ayuda con una carta
cuéntame un chiste
la casa es grande y bonita
vamos al cine esta noche
por qué el cielo es azul
escribe un poema sobre el mar
tengo mucha hambre
el perro duerme en el jardín
nos vemos pronto`),
pt: L(`oi tudo bem com você
bom dia a todos
muito obrigado por tudo
não sei o que fazer hoje
quero comer alguma coisa boa
onde fica a estação
amanhã a gente conversa
gosto muito dessa música
quanto custa este carro
me explica como isso funciona
como está o tempo hoje
preciso de ajuda com uma carta
me conta uma piada
a casa é grande e bonita
vamos ao cinema esta noite`),
fr: L(`salut comment vas-tu
bonjour à tous
merci beaucoup pour tout
je ne sais pas quoi faire aujourd'hui
je veux manger quelque chose de bon
où est la gare
on en parle demain
j'aime beaucoup cette chanson
combien coûte cette voiture
explique-moi comment ça marche
quel temps fait-il aujourd'hui
j'ai besoin d'aide pour une lettre
raconte-moi une blague
la maison est grande et belle
on va au cinéma ce soir`),
it: L(`ciao come stai
buongiorno a tutti
grazie mille di tutto
non so cosa fare oggi
voglio mangiare qualcosa di buono
dov'è la stazione
ne parliamo domani
mi piace molto questa canzone
quanto costa questa macchina
spiegami come funziona
che tempo fa oggi
ho bisogno di aiuto con una lettera
raccontami una barzelletta
la casa è grande e bella
andiamo al cinema stasera`),
de: L(`hallo wie geht es dir
guten Morgen zusammen
vielen Dank für alles
ich weiß nicht was ich heute machen soll
ich möchte etwas Gutes essen
wo ist der Bahnhof
wir reden morgen darüber
ich mag dieses Lied sehr
wie viel kostet dieses Auto
erklär mir wie das funktioniert
wie ist das Wetter heute
ich brauche Hilfe bei einem Brief
erzähl mir einen Witz
das Haus ist groß und schön
wir gehen heute Abend ins Kino`),
ja: L(`こんにちは、元気ですか
おはようございます
どうもありがとうございます
今日は何をしようかな
おいしいものが食べたい
駅はどこですか
明日ゆっくり話しましょう
この歌がとても好きです
この車はいくらですか
これはどうやって動くのか教えて
今日の天気はどうですか
手紙を書くのを手伝って
冗談を言って
家は大きくてきれいです
今夜映画に行こう`),
zh: L(`你好，你最近怎么样
大家早上好
非常感谢你
今天不知道做什么
我想吃点好吃的
车站在哪里
明天再聊吧
我很喜欢这首歌
这辆车多少钱
告诉我这是怎么工作的`),
ko: L(`안녕하세요 잘 지내세요
좋은 아침입니다
정말 감사합니다
오늘 뭐 할지 모르겠어요
맛있는 거 먹고 싶어요
역이 어디예요
내일 이야기해요
이 노래 정말 좋아해요
이 차 얼마예요
이거 어떻게 작동하는지 알려줘`),
ru: L(`привет как дела
всем доброе утро
большое спасибо за всё
не знаю что делать сегодня
хочу съесть что-нибудь вкусное
где находится вокзал
поговорим завтра
мне очень нравится эта песня
сколько стоит эта машина
объясни как это работает`),
ar: L(`مرحبا كيف حالك
صباح الخير للجميع
شكرا جزيلا على كل شيء
لا أعرف ماذا أفعل اليوم
أريد أن آكل شيئا لذيذا
أين المحطة
نتحدث غدا
أحب هذه الأغنية كثيرا
كم سعر هذه السيارة
اشرح لي كيف يعمل هذا`),
};
/** Off topic for every memory here. */
export const QUIET2: Record<string, string[]> = {
"es greetings": L(`buenos dias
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
"es no accents": L(`recomiendame una pelicula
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
"es sentences": L(`¿Me ayudas a escribir un discurso de graduación?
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
spanglish: L(`hey que tal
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
pt: L(`bom dia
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
fr: L(`bonjour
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
"it de": L(`buongiorno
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
"ja zh ko ru ar": L(`おはよう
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
"en small talk": L(`good morning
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
/** Short English messages and an English cue each should reach by meaning. */
export const EN_PAIRS: [string, string][] = L(`he started jogging | running routine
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
/** Cues in other languages, short and without accents where that is hard. */
export const FOREIGN_CUES: string[] = L(`cita dentista
llanta ponchada
corte de pelo
renta del mes
clase de natacion
pastillas de mama
boda de Ana
perro enfermo
jefe enojado
llaves perdidas
recibo de luz
vuelo a Lima
carro nuevo
el gym
mi suegra
tarea de Leo
turno de noche
junta del lunes
cumple de papa
mudanza
alergia al polen
fuga en la cocina
contrato del depa
pasaporte vencido
seguro del auto
entrevista de trabajo
examen de manejo
banco
hospital
hotel
animal
doctor
final
total
taxi
Mama Rosa
Tio Beto
Casa Olmo
La Perla
lo del dentista
esa cosa de la muela
rentar un carro
bajar de peso
dejar de fumar
correr en la manana
se fue de la ciudad
murio mi abuelo
consulta com medico
aluguel do mes
aula de natacao
rendez-vous dentiste
pneu creve
cours de natation
appuntamento dal dentista
Zahnarzttermin
kaputter Reifen
歯医者の予約
家賃の支払い
水泳教室
牙医预约
치과 예약
приём у стоматолога
موعد طبيب الأسنان
lo que dijo el doctor
nieve en las llantas
proyecto de ciencias
ensayo del coro
plomero del bano`);
/** English cues that may look foreign to a list or to the model. */
export const HARD_ENGLISH_CUES: string[] = L(`résumé
résumé rewrite
café on Main
Pokémon cards
the Garcia wedding
Gutierrez invoice
Lopez & Sons
Dr. Nakamura
Señor Frog's
San Diego office
Los Alamos trip
El Paso warehouse
Las Vegas trip
Santa Cruz surf shop
Buenos Aires flight
São Paulo client
Rio carnival
Paris in spring
Berlin marathon
Tokyo layover
Spanish lessons
learn Spanish
Spanish homework
French class
Duolingo streak
Portuguese tutor
German exam
Japanese dinner
taco Tuesday
burrito place
quesadilla recipe
sangria night
paella pan
siesta
fiesta decorations
flamenco class
salsa class
tango lessons
mariachi band
guacamole
empanadas
tortilla press
churros
tapas bar
chorizo
croissant recipe
baguette
sauerkraut
kimchi
ramen shop
sushi class
karate belt
origami
tiramisu
gnocchi
pho place
KX-41
QX-20 filter
VPN
HOA dues
IRS audit
DMV
PTA meeting
Q3 OKRs
AWS bill
iPhone 15
IKEA shelf
Honda Civic
Toyota recall
Chipotle order
Verizon bill
Kowalski contract
Nguyen's nails
Priya's visa
Xiomara
Joaquin
Mateo's recital
Abuela
abuela's recipe
quinceañera
tía's house
mi casa
feng shui
haiku
pro bono work
ad hoc meeting
per diem
quid pro quo
status quo
alma mater
déjà vu
carpe diem
faux pas
hors d'oeuvres
à la mode
cul-de-sac
zeitgeist
kindergarten
poltergeist
doppelgänger`);
