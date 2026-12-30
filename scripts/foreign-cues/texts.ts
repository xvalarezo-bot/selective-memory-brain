// Made-up texts that the direction in src/foreign-direction.ts is learned from
// (scripts/foreign-cues/train.ts). They are short, as cues are, and on every
// subject. The English ones hold what looks foreign and isn't: names, places,
// food, loanwords, lessons in another language. None of them is used to score
// the guard on the held-out set (scripts/foreign-cues/held-out.ts).

import { EN_PAIRS } from "./cases.js";

const lines = (s: string) => s.trim().split("\n").map(x => x.trim()).filter(Boolean);
/** What people say in ten languages, on nothing in particular. */
const SENTENCES: Record<string, string[]> = {
es: lines(`hola cómo estás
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
pt: lines(`oi tudo bem com você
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
fr: lines(`salut comment vas-tu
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
it: lines(`ciao come stai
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
de: lines(`hallo wie geht es dir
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
ja: lines(`こんにちは、元気ですか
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
zh: lines(`你好，你最近怎么样
大家早上好
非常感谢你
今天不知道做什么
我想吃点好吃的
车站在哪里
明天再聊吧
我很喜欢这首歌
这辆车多少钱
告诉我这是怎么工作的`),
ko: lines(`안녕하세요 잘 지내세요
좋은 아침입니다
정말 감사합니다
오늘 뭐 할지 모르겠어요
맛있는 거 먹고 싶어요
역이 어디예요
내일 이야기해요
이 노래 정말 좋아해요
이 차 얼마예요
이거 어떻게 작동하는지 알려줘`),
ru: lines(`привет как дела
всем доброе утро
большое спасибо за всё
не знаю что делать сегодня
хочу съесть что-нибудь вкусное
где находится вокзал
поговорим завтра
мне очень нравится эта песня
сколько стоит эта машина
объясни как это работает`),
ar: lines(`مرحبا كيف حالك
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

const list = (s: string) => s.trim().split(/\n|;/).map(x => x.trim()).filter(Boolean);
/** Each item in a few of the frames, in turn, so none goes with only one item. */
const spread = (items: string[], frames: string[], each: number) =>
  items.flatMap((x, i) => Array.from({ length: each }, (_, k) => frames[(i * each + k) % frames.length].replace("_", x)));

const NAMES = list(`Mateo;Sofía;Guadalupe;Joaquín;Xiomara;Paola;Ignacio;Esteban;Rocío;Beatriz;Hernández;Gutiérrez;Morales;Castillo;Vargas;Giulia;Lorenzo;Matteo;Bianchi;Pierre;Élodie;Lefèvre;Jürgen;Wolfgang;Schneider;Annika;Søren;Kowalski;Agnieszka;Dmitri;Olga;Petrov;Yuki;Haruto;Nakamura;Nguyen;Linh;Priya;Rajesh;Chaudhary;Fatima;Omar;Khalid;Jin;Wei;Zhang;Park;Kim;João;Fernanda;Tiago;Oliveira;Emily;Jack;Olivia;Harper;Thompson;Baker;Grandma;Uncle Bob`);
const PLACES = list(`Los Angeles;San Diego;El Paso;Las Vegas;Santa Fe;San Antonio;La Jolla;Del Mar;Palo Alto;Sacramento;Puerto Rico;Costa Rica;Buenos Aires;Mexico City;Guadalajara;Bogotá;Lima;Madrid;Barcelona;Sevilla;Lisbon;Rio;Paris;Nice;Lyon;Montréal;Rome;Milan;Naples;Berlin;Munich;Vienna;Tokyo;Kyoto;Osaka;Seoul;Beijing;Hanoi;Mumbai;Cairo;Marrakesh;Istanbul;Athens;Warsaw;Prague;Baton Rouge;Des Moines;Boise;Newark;Chicago`);
const FOOD = list(`tacos;burritos;quesadillas;churros;empanadas;guacamole;salsa;chorizo;paella;tapas;sangria;margaritas;croissants;baguettes;crêpes;quiche;ratatouille;gnocchi;tiramisu;lasagna;risotto;espresso;cappuccino;sauerkraut;schnitzel;pretzels;sushi;ramen;tofu;miso soup;kimchi;pho;dim sum;curry;naan;hummus;falafel;baklava;pierogi;goulash;açaí;pancakes;meatloaf;chili;apple pie;oatmeal`);
const TONGUES = list(`Spanish;French;Italian;German;Portuguese;Japanese;Korean;Mandarin;Russian;Arabic;Latin;Greek`);

/** Cues of the kind that is hardest to tell. */
const HARD_ENGLISH = lines(`résumé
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
const HARD_FOREIGN = lines(`cita dentista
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

export const ENGLISH = [
  ...HARD_ENGLISH, ...EN_PAIRS.map(([, cue]) => cue),
  ...spread(NAMES, ["_'s recital", "lunch with _", "call _ back", "_'s birthday", "_ the electrician", "the _ contract", "Dr. _", "meeting _ on Friday", "_'s new job", "email from _", "dinner at _'s house", "_ is moving out", "gift for _", "the _ wedding", "_'s school play", "ask _ about the car"], 4),
  ...spread(PLACES, ["_ trip", "flight to _", "the _ office", "moving to _", "weather in _", "hotel in _", "the _ warehouse", "vacation in _", "our week in _", "train from _", "the _ client", "conference in _"], 3),
  ...spread(FOOD, ["_ recipe", "_ place downtown", "best _ in town", "making _ on Sunday", "_ for the party", "_", "allergic to _", "that _ truck", "leftover _"], 3),
  ...spread(TONGUES, ["learn _", "_ class", "translate this to _", "_ homework", "_ tutor", "how do you say thanks in _", "practising _ verbs", "a _ dictionary", "_ exam", "speak _ at work", "watching _ films", "_ lessons on Tuesday"], 5),
  ...list(`résumé;résumé help;résumé rewrite;café on the corner;the café owner;naïve mistake;fiancé's parents;fiancée;déjà vu;à la carte;à la mode;a la carte menu;hors d'oeuvres;crème brûlée;soufflé;entrée;façade;cliché;touché;exposé;matinée;protégé;sauté pan;purée;jalapeño;piñata;quinceañera dress;El Niño;señor discount;siesta;fiesta;fiesta decorations;salsa dancing;tango lessons;flamenco show;mariachi band;macho attitude;patio;poncho;bodega on the corner;barrio history;plaza parking;casa de Fruta stop;hasta la vista;mi casa, that restaurant;que sera sera;c'est la vie;carpe diem;et cetera;ad hoc meeting;pro bono work;per diem;quid pro quo;status quo;alma mater;in vitro;vice versa;bona fide offer;curriculum vitae;persona non grata;magnum opus;alter ego;alibi;agenda;area code;aroma candles;formula for the baby;kindergarten;poltergeist;zeitgeist;doppelgänger;wanderlust;über expensive;Oktoberfest;autobahn;dachshund;karate belt;judo;origami;haiku;karaoke;tsunami;emoji;manga;anime club;feng shui;tai chi;yoga;karma;guru;pajamas;shampoo;safari;kayak;tattoo;ballet;cul-de-sac;faux pas;coup;RSVP;rendezvous;en route;en suite bathroom;debut album;bouquet;chauffeur;silhouette;boutique;cinema;opera;piano;cello;soprano;tempo;finale;diva;paparazzi;graffiti;villa;gala;pasta;pizza night;panini;latte;mocha;macchiato;prosciutto;Caro-Kann;Clair de Lune;Casa Bonita;La Croix;Mazda;Toyota recall;Honda Civic;Hyundai lease;IKEA shelf;Volkswagen;Chipotle order;Taco Bell;Trader Joe's;Adidas;Nestlé;L'Oréal;Zara return;Verizon bill;Xerox;Marzipan the cat;Paco the dog;Luna;Coco`),
  ...list(`knee surgery;dentist appointment;flat tire;rent is due;landlord;broken boiler;car insurance;oil change;gym;running shoes;marathon training;half marathon;yoga mat;back pain;migraine;allergy shots;flu;new glasses;eye exam;blood pressure;sleep schedule;night shift;overtime;promotion;performance review;boss;coworker drama;quarterly report;budget meeting;slide deck;client call;deadline;invoice;tax return;refund;credit card;mortgage;savings goal;student loan;scholarship;final exam;homework;math tutor;science fair;school bus;field trip;lunch box;soccer practice;swim class;piano lesson;violin;guitar strings;choir;band rehearsal;concert tickets;movie night;book club;library card;overdue book;podcast;garden;tomatoes;roses;compost;lawn;leaky roof;kitchen sink;plumber;paint colors;bathroom tiles;new couch;moving boxes;storage unit;garage door;spare key;alarm code;wifi password;router;laptop;phone screen;printer ink;camera lens;dog walker;cat food;vet;puppy training;fish tank;bird feeder;beehive;passport;visa;airport pickup;aisle seat;red suitcase;road trip;camping;tent;hiking boots;ski pass;beach house;sailing;fishing;birthday cake;baby shower;wedding toast;anniversary;funeral;divorce;first date;breakup;best friend;neighbor;babysitter;mother-in-law;brother's visit;family reunion;Thanksgiving;Christmas list;Halloween costume;snow tires;ice storm;power outage;recycling day;parking ticket;jury duty;voting;volunteer shift;church;book of poems;chess;poker night;video game;knitting;sourdough;coffee;decaf;tea;wine;whiskey;vegetarian;peanut allergy;gluten free;diet;meal prep;grocery run;coupon;return policy;warranty;haircut;beard trim;manicure;dry cleaning;black dress;winter coat;size nine;ring size;tattoo idea;therapy notes;quit smoking;drink more water;morning person;hates mornings;afraid of flying;left-handed;color blind;favorite song;favorite color;lucky number;nickname;hometown;first car;old job;dream house;bucket list`),
  ...list(`that thing with the roof;the guy who fixes the sink;when do I need to be there;where did I park;what did the doctor say;who has the spare key;how much do I owe her;my son's teacher;my mom's pills;no more dairy;no onions please;he moved away;he got the job;she had the baby;me and my sister;come home early;die cast cars;a man, a plan;pan for eggs;son and daughter;as soon as I land;once a month;ten to six;the red one, not the blue;do not disturb;late again;too loud;so tired lately;out of milk;up all night;in and out;on call this weekend;off sugar;it broke again;the one by the river;same as last year;next to the bank;before the kids wake up;after the merger;until the cast comes off`),
];

export const FOREIGN = [
  ...Object.values(SENTENCES).flat(), ...HARD_FOREIGN,
  ...spread(NAMES.slice(0, 40), ["cumpleaños de _", "boda de _", "cita con _", "la casa de _", "el regalo de _", "llamar a _", "clase con _", "lo que dijo _", "aniversaire de _", "aniversário de _", "Geburtstag von _", "compleanno di _", "la tía _", "mi primo _"], 3),
  ...spread(PLACES.slice(0, 40), ["viaje a _", "vuelo a _", "la oficina de _", "vacaciones en _", "me mudo a _", "voyage à _", "viagem para _", "Reise nach _", "viaggio a _", "el hotel en _"], 2),
  ...spread(FOOD.slice(0, 30), ["receta de _", "los mejores _", "_ para la fiesta", "alérgico a _", "recette de _", "receita de _", "Rezept für _", "ricetta di _"], 1),
  ...list(`cita con el dentista;cita dentista;llanta ponchada;llanta;renta;la renta;pagar la renta;el casero;caldera rota;seguro del carro;seguro;cambio de aceite;gimnasio;el gym;zapatos para correr;maraton;medio maratón;dolor de espalda;dolor de cabeza;migraña;alergias;alergia;gripe;lentes nuevos;examen de la vista;presion alta;turno de noche;turno;horas extra;ascenso;jefe;mi jefe;jefa;chisme del trabajo;reporte trimestral;junta de presupuesto;junta;presentacion;llamada con cliente;fecha limite;factura;impuestos;declaracion de impuestos;reembolso;tarjeta de credito;hipoteca;ahorros;beca;examen final;tarea;tarea de mate;feria de ciencias;camion escolar;excursion;lonchera;practica de futbol;natacion;clase de piano;violin nuevo;cuerdas de guitarra;coro;ensayo;boletos del concierto;noche de cine;club de lectura;biblioteca;libro vencido;jardin;tomates;rosas;pasto;gotera;fregadero;plomero;el plomero;pintura;azulejos;sofa nuevo;mudanza;cajas;bodega;garaje;puerta del garaje;llave de repuesto;codigo de la alarma;clave del wifi;computadora;pantalla rota;impresora;camara;paseador de perros;comida del gato;veterinario;cachorro;pecera;colmena;pasaporte;recoger en el aeropuerto;asiento de pasillo;maleta roja;viaje en carro;acampar;botas;playa;casa de playa;pescar;pastel de cumple;baby shower de mi prima;brindis;aniversario;entierro;divorcio;primera cita;ruptura;mejor amiga;vecino;vecina ruidosa;niñera;suegra;mi suegra;visita de mi hermano;reunion familiar;navidad;lista de regalos;disfraz;tormenta;se fue la luz;basura los martes;multa;votar;iglesia;poemas;ajedrez;noche de poker;videojuego;tejer;masa madre;cafe;cafe descafeinado;te verde;vino;vegetariana;alergia al cacahuate;sin gluten;dieta;el super;cupon;garantia;corte de pelo;barba;uñas;tintoreria;vestido negro;abrigo;talla nueve;anillo;tatuaje;dejar de fumar;tomar mas agua;madrugar;miedo a volar;zurdo;daltonico;cancion favorita;color favorito;numero de la suerte;apodo;pueblo natal;primer carro;trabajo viejo;casa soñada;manzana;libro;perro;gato;agua;luz;mama;papa;abuela;hijo;hija;esposo;novia;dinero;trabajo;escuela;doctor nuevo;medicina;pastillas;hospital de mi tia;cocina;baño;cuarto;mesa;silla;lunes;viernes;enero;diciembre`),
  ...list(`eso del techo;el señor que arregla el lavabo;a que hora tengo que llegar;donde me estacione;que dijo el doctor;quien tiene la llave;cuanto le debo;la maestra de mi hijo;las pastillas de mi mama;ya no tomo leche;sin cebolla por favor;se mudo;le dieron el trabajo;ya nacio la bebe;mi hermana y yo;una vez al mes;el rojo, no el azul;tarde otra vez;mucho ruido;ando muy cansada;ya no hay leche;toda la noche despierto;otra vez se rompio;el que esta junto al rio;igual que el año pasado;al lado del banco;antes de que despierten los niños;hasta que me quiten el yeso;lo de la muela;esa vez en la playa;cuando nos conocimos;no me gusta;me choca;que padre;la neta;lo de siempre;otra vez lo mismo;ya casi;por fin;el mero dia`),
  ...list(`la meeting del lunes;mi landlord;el deadline del report;parquear el carro;lonche de los kids;el truck de mi dad;mandar el email;la password del wifi;mi boss esta mad;checar el schedule;la party de Saturday;hacer el laundry;el parking ticket de ayer;mi appointment con el doctor;el bill de la luz;la baby shower de Ana;ir al mall;el homework de mi niño;la troca;las biles;el rufo;mi break;taxes de este año;el freezer se rompio;la babysitter nueva`),
  ...list(`rendez-vous dentiste;pneu crevé;loyer;le propriétaire;assurance voiture;mal de dos;allergie;nouvelles lunettes;patron;réunion lundi;impôts;remboursement;examen final;devoirs;cours de natation;leçon de piano;chorale;jardin;fuite d'eau;plombier;déménagement;clé de rechange;mot de passe;ordinateur;vétérinaire;chiot;passeport;valise rouge;plage;gâteau;mariage;belle-mère;voisin;Noël;échecs;café;végétarien;coupe de cheveux;robe noire;arrêter de fumer;chanson préférée;pomme;livre;eau;fille;fils;argent;travail;école;ce qu'a dit le médecin`),
  ...list(`consulta com dentista;pneu furado;aluguel;dono do apartamento;seguro do carro;dor nas costas;alergia a amendoim;óculos novos;chefe;reunião segunda;imposto;reembolso do voo;prova final;lição de casa;aula de natação;aula de piano;coral;jardim;vazamento;encanador;mudança;chave reserva;senha do wifi;computador;veterinário;filhote;passaporte;mala vermelha;praia;bolo;casamento;sogra;vizinho;Natal;xadrez;cafezinho;vegetariano;corte de cabelo;vestido preto;parar de fumar;música favorita;maçã;livro;água;filha;filho;dinheiro;trabalho;escola;o que o médico falou`),
  ...list(`appuntamento dentista;gomma a terra;affitto;padrone di casa;assicurazione auto;mal di schiena;allergia;occhiali nuovi;capo;riunione lunedì;tasse;rimborso;esame finale;compiti;corso di nuoto;lezione di piano;coro;giardino;perdita d'acqua;idraulico;trasloco;chiave di riserva;parola d'ordine;veterinario;cucciolo;passaporto;valigia rossa;spiaggia;torta;matrimonio;suocera;vicino;Natale;scacchi;taglio di capelli;smettere di fumare;mela;libro;figlia;soldi`),
  ...list(`Zahnarzt Termin;platter Reifen;Miete;Vermieter;Autoversicherung;Rückenschmerzen;Allergie;neue Brille;Chef;Besprechung Montag;Steuern;Rückerstattung;Abschlussprüfung;Hausaufgaben;Schwimmkurs;Klavierstunde;Chor;Garten;Wasserschaden;Klempner;Umzug;Ersatzschlüssel;Passwort;Rechner;Tierarzt;Welpe;Reisepass;roter Koffer;Strand;Kuchen;Hochzeit;Schwiegermutter;Nachbar;Weihnachten;Schach;Haarschnitt;schwarzes Kleid;aufhören zu rauchen;Apfel;Buch;Wasser;Tochter;Sohn;Geld;Arbeit;Schule;was der Arzt gesagt hat`),
  ...list(`歯医者;家賃;大家さん;車の保険;腰痛;アレルギー;新しい眼鏡;上司;月曜の会議;税金;期末試験;宿題;水泳;ピアノのレッスン;合唱;庭;水漏れ;引っ越し;合鍵;パスワード;獣医;子犬;パスポート;赤いスーツケース;海;ケーキ;結婚式;隣の人;将棋;散髪;禁煙;りんご;本;娘;お金;医者が言ったこと`),
  ...list(`牙医;房租;房东;汽车保险;背痛;过敏;新眼镜;老板;周一开会;交税;期末考试;作业;游泳课;钢琴课;搬家;备用钥匙;密码;兽医;护照;海边;蛋糕;婚礼;邻居;剪头发;戒烟;치과;월세;집주인;자동차 보험;허리 통증;알레르기;새 안경;상사;월요일 회의;세금;기말고사;숙제;수영 수업;피아노 레슨;이사;비밀번호;수의사;여권;해변;케이크;결혼식;이웃;금연`),
  ...list(`стоматолог;аренда;хозяин квартиры;страховка;боль в спине;аллергия;новые очки;начальник;встреча в понедельник;налоги;экзамен;домашнее задание;бассейн;урок пианино;переезд;запасной ключ;пароль;ветеринар;паспорт;пляж;торт;свадьба;сосед;стрижка;бросить курить;طبيب الأسنان;الإيجار;تأمين السيارة;ألم الظهر;حساسية;نظارة جديدة;المدير;اجتماع الاثنين;ضرائب;امتحان;واجب منزلي;سباحة;كلمة السر;جواز السفر;شاطئ;كعكة;زفاف;جار`),
];
