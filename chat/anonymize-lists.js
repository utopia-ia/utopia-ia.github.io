// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// The word lists of the feedback anonymizer (anonymize.js): which capitalized words are never a name, first names,
// surnames, places, companies, the products and platforms that are kept, and the patterns around a name. Keys are
// folded: NFD, marks removed, lower case. Common names and public places and companies only; nothing about anyone.
// No imports and no network: the same file runs in Node for the tests.
export const fold = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const set = (s) => new Set(s.trim().split(/\s*\|\s*|\s{2,}|\n/).flatMap((x) => x.split(' ')).filter(Boolean).map(fold));
const multi = (s) => new Set(s.split('|').map((x) => fold(x.trim())).filter(Boolean));

// Capitalized words that are never a name by themselves (sentence starts, greetings, days, months, languages…).
export const STOP = set(`
el la los las lo un una unos unas al del de y e o u ni que quien quienes cual cuales como cuando donde adonde cuanto cuanta cuantos cuantas
por para con sin sobre entre hasta desde hacia segun en a ante bajo tras durante mediante si no ya aun pero mas menos muy mucho mucha muchos muchas
poco poca pocos pocas todo toda todos todas nada algo alguien nadie alguno alguna algunos algunas ninguno ninguna este esta esto estos estas ese esa eso esos esas
aquel aquella aquello aquellos aquellas aqui ahi alli alla aca hoy ayer manana anoche ahora luego despues antes entonces siempre nunca jamas tambien tampoco
quiza quizas ademas incluso solo asi porque pues bueno buena buenos buenas malo mala bien mal vale ok okay claro perfecto genial estupendo gracias hola adios oye oiga
mira mire perdona perdone perdon disculpa disculpe porfa favor yo tu el ella ellos ellas nosotros nosotras vosotros vosotras usted ustedes me te se nos os le les
mi mis tus su sus nuestro nuestra nuestros nuestras vuestro vuestra otro otra otros otras mismo misma cada cualquier cualquiera varios varias ambos
primero primera segundo segunda tercero tercera ultimo ultima nuevo nueva gran grande mejor peor mayor menor senor senora senorita sr sra srta don dona dna dr dra
estimado estimada estimados querido querida queridos saludos atentamente cordialmente abrazo besos feliz felices enhorabuena felicidades ano
nota notas ojo atencion aviso importante ejemplo ejemplos resumen conclusion conclusiones paso pasos opcion opciones ventajas desventajas inconvenientes
pros contras introduccion objetivo objetivos problema problemas solucion soluciones respuesta pregunta preguntas error errores codigo datos dato tabla lista
total fecha hora nombre nombres apellido apellidos direccion telefono movil correo email asunto empresa cliente titular cuenta importe concepto referencia
factura pedido tema idea ideas consejo consejos recomendacion punto puntos parte capitulo seccion anexo indice tarea tareas plan cosa cosas
gobierno estado ley leyes decreto real reglamento constitucion hacienda seguridad social sanidad educacion justicia trabajo vivienda igualdad cultura
economia interior defensa trafico proteccion comunidad union europea congreso senado tribunal supremo dios virgen santo santa san
navidad navidades nochebuena nochevieja reyes semana pascua carnaval halloween internet web wifi
lunes martes miercoles jueves viernes sabado domingo enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre
primavera verano otono invierno espanol ingles frances aleman italiano portugues catalan euskera gallego chino japones
i i'm i've i'd i'll im the a an and or but nor if then so because as at by for from in into of off on onto out over to up with without within about above
after against along among around before behind below beside between beyond during except inside near since through toward towards under until upon via
this that these those there here it its it's he she we they you your yours my mine our ours their theirs his her hers him them me us
what which who whom whose why how when where whatever yes not nope yeah yep hello hi hey dear thanks thank please sorry sincerely regards best cheers kind warm
tip tips warning caution example examples summary step steps option options cons conclusion introduction overview problem solution answer question
code data table list date time name address phone subject company client account amount also just maybe perhaps now today tonight tomorrow yesterday
first second third next last finally new old great good bad sure well let let's can could would should will shall might must do does did done
have has had is are was were be been being get got make use try add remove check open close run install update create write read find show tell give
help explain translate fix keep see look start stop go set call here's there's that's what's who's how's we're you're they're don't doesn't didn't
can't won't isn't aren't wasn't weren't monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun
january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec
spring summer autumn fall winter english spanish french german italian portuguese basque galician chinese japanese korean russian arabic hindi
dutch swedish norwegian danish finnish polish greek turkish latin hebrew american british european african asian latino latina hispanic mexican
argentinian argentine colombian chilean peruvian canadian australian indian irish scottish welsh christmas easter thanksgiving god world earth
mr mrs ms miss sir madam prof professor co
clave claves contraseña contraseñas password passwords usuario usuaria usuarios
soy es era fue eres somos explicame hablame cuentame dime dame hazme haz escribe escribeme resume resumeme traduce traduceme describe describeme
compara comparame define calcula busca buscame genera dibuja recomienda recomiendame sugiere corrige revisa mejora analiza convierte ordena enumera
redacta crea muestrame ensename pon ponme summarize summarise compare list calculate search generate draw recommend suggest review improve analyze
analyse convert sort rewrite rephrase outline name`);

// Function words that may be cut from the END of a span.
export const FUNC = set('de del la las los el y i e o of the and van von der den da das do dos di du le');
export const CONNECT = set('de del la las los el van von der den da das do dos di du le of the');
export const CONNECT_SURNAME = set('y i e');   // only between two surnames: «Puig i Ferrer», «Ortega y Gasset»

export const FIRST_NAMES = set(`
antonio jose manuel francisco juan david javier daniel carlos jesus alejandro miguel rafael pedro pablo angel sergio fernando jorge luis alberto alvaro
adrian diego raul enrique ramon vicente ivan ruben oscar andres joaquin santiago eduardo victor roberto jaime mario ignacio alfonso salvador ricardo marcos
jordi emilio julian julio guillermo gabriel tomas agustin marc gonzalo felix hugo mateo martin lucas leo nicolas iker unai aitor asier mikel inaki xavier xose
borja inigo nacho paco pepe manolo quique toni dani alex samuel hector lorenzo sebastian cristian marco bruno izan thiago gael
maria carmen josefa isabel ana laura cristina marta francisca lucia mercedes antonia dolores elena sara paula raquel rosa pilar manuela concepcion julia beatriz
nuria silvia irene patricia rocio andrea teresa montserrat rosario encarnacion alba sonia monica alicia sandra angela inmaculada marina susana yolanda natalia
eva claudia noelia esther veronica carolina sofia lorena ines begona miriam nerea ainhoa itziar amaia leire olatz maite idoia iratxe uxue montse noemi almudena
macarena lourdes luisa margarita victoria gloria amparo esperanza soledad consuelo remedios milagros nieves luz paz celia olga emma valeria martina daniela carla
lola jimena candela aitana ariadna judith tamara rebeca vanesa fatima josefina adela ainara florencia
james john robert michael william richard joseph thomas charles christopher matthew anthony mark donald steven paul andrew joshua kenneth kevin brian george
timothy ronald edward jason jeffrey ryan jacob gary nicholas eric jonathan stephen larry justin scott brandon benjamin gregory alexander frank patrick
raymond jack dennis jerry tyler aaron adam nathan henry douglas zachary peter kyle ethan walter noah jeremy keith roger terry gerald harold sean austin carl
arthur lawrence dylan jesse bryan billy joe bruce logan albert alan wayne elijah randy roy vincent ralph eugene russell bobby philip louis tom tim mike chris
matt dan sam ben nick jim bob steve liam oliver harry charlie jake connor callum kieran owen rhys priya raj arjun
mary jennifer linda elizabeth barbara susan jessica sarah karen lisa nancy betty margaret ashley kimberly emily donna michelle carol amanda dorothy melissa
deborah stephanie rebecca sharon cynthia kathleen amy shirley anna brenda pamela nicole helen samantha katherine christine debra rachel carolyn janet
catherine heather diane ruth julie olivia joyce virginia kelly lauren christina joan evelyn megan cheryl hannah jacqueline martha ann madison frances kathryn
janice jean abigail alice judy sophia grace denise doris marilyn danielle beverly isabella theresa diana natalie brittany charlotte marie kayla alexis lori
chloe sophie lucy ella mia amelia isla ava freya
rodrigo mohamed mohammed muhammad ahmed ali omar youssef hamza rayan ismael josep mariano alfredo domingo felipe cesar gregorio esteban arturo valentin
pau rafa benito german ernesto abel joel fermin simon cristobal jacinto eugenio teodoro leandro mauricio matias maximo nestor norberto octavio orlando
pascual patricio ramiro rogelio saul severino tobias ulises valerio xabier xabi xavi jon ander gorka ibon imanol josu julen koldo oier patxi txema eneko
aimar aritz benat ibai joseba peio urko endika aleix arnau biel eloi enric ferran gerard guillem isaac jaume joan lluis marti nil oriol pol pere quim
sergi adria albert andreu bernat carles didac eduard ernest esteve francesc genis ignasi lluc marcel miquel narcis ricard xoan brais anxo uxio xurxo
iago roi aaron abraham adolfo amadeo anibal armando aurelio baltasar bartolome basilio benjamin bernardo blas braulio camilo candido carmelo casimiro
cayetano celestino cipriano claudio conrado constantino cosme damian dario desiderio dionisio edgar efren elias eliseo eloy emiliano eusebio evaristo
ezequiel fabian fabio faustino federico feliciano fidel florencio florentino fulgencio gaspar genaro gerardo gilberto gines gustavo hilario horacio
humberto ildefonso isidoro isidro jacobo jeronimo josue justino lazaro leonardo leopoldo luciano lucio macario marcelino marcial marcelo moises
nazario nicanor noe olegario paulino pelayo prudencio quintin romualdo rosendo sabino saturnino serafin sixto tadeo teofilo timoteo urbano
valeriano venancio virgilio zacarias enzo luca nico ian eric erik axel adam teo yusuf juanjo juanma chema kike nando fran javi migue chus edu
juana angeles lidia catalina alejandra emilia clara aurora blanca laia elisa noa vega triana alma adriana gabriela estefania leticia mireia ximena
mari marisa maribel marisol pili charo conchi concha paqui puri encarna rosi tona merche nati inma chelo loli mamen pepa pepi gema gemma lupe sole nuri
bea cris susi isa amalia anabel asuncion aurelia benita berta carlota cecilia constanza diana edurne elvira enriqueta ester estela eugenia eulalia
fabiola felisa fernanda filomena genoveva georgina gisela guadalupe helena herminia hortensia ingrid isidora jacinta joaquina juliana leonor liliana
luciana marcela mariana matilde melisa micaela natividad paloma petra purificacion ramona regina sabina salome samanta tatiana teodora trinidad
ursula valentina vicenta violeta xenia yaiza zaida zoe zurine ane irati nahia malen garazi haizea irune izaro jone june lorea maialen naroa oihane
saioa aroa arlet neus queralt roser txell anna jana lara lia vera elsa gala iria julieta maia mara nora sabela uxia xiana siobhan jess
vero moni santi tere guille manu sebas rober maca piluca mery juanpe josema pachi lucho`);

// First names that are also everyday words: never a name in lower case, and only capitalized ones propagate.
export const AMBIGUOUS = set(`
rosa pilar luz paz sol mar mercedes victoria dolores angel jesus cruz rocio nieves reyes consuelo esperanza soledad amparo rosario gloria aurora alba blanca
clara estrella margarita remedios milagros concepcion asuncion inmaculada candela vega iris abril julio marina angeles leo salvador marcos tomas justo
modesto clemente belen luna cielo alma dulce linda bella flor felicidad fe caridad piedad socorro olvido libertad leon
will mark bill may june april grace hope faith joy rose frank art bob jack sue pat dean ray rob don guy nick gene jean chase page hunter mason summer
autumn dawn ivy jade ruby amber crystal daisy holly lily violet sky river rock christian earl sandy robin drew miles lance carol august
nil vera gala tito dalia violeta coral estela gracia paloma pura sole triana noe isa pau fran
maximo urbano marcial cesar pascual benjamin candido armando jacinto hortensia natividad purificacion encarna concha diana gema lidia trinidad`);

export const SURNAMES = set(`
garcia rodriguez gonzalez fernandez lopez martinez sanchez perez gomez martin jimenez ruiz hernandez diaz moreno munoz alvarez romero alonso gutierrez
navarro torres dominguez vazquez ramos gil ramirez serrano blanco molina morales suarez ortega delgado castro ortiz rubio marin sanz nunez iglesias medina
garrido cortes castillo santos lozano guerrero cano prieto mendez cruz calvo gallego vidal leon marquez herrera pena flores cabrera campos vega fuentes
carrasco diez caballero reyes nieto aguilar pascual santana herrero lorenzo montero hidalgo gimenez ibanez ferrer duran santiago benitez mora vicente
vargas arias carmona crespo roman pastor soto saez velasco moya soler parra esteban bravo gallardo rojas llorente villanueva pando puig etxeberria
etxebarria goikoetxea aguirre echeverria urrutia sanz paz
smith johnson williams brown jones miller davis wilson anderson taylor thomas moore jackson thompson white harris clark lewis robinson walker young
allen king wright scott hill green adams baker nelson carter mitchell roberts turner phillips campbell parker evans edwards collins stewart morris murphy
cook rogers morgan cooper peterson reed bailey bell kelly howard ward cox richardson wood watson brooks bennett gray hughes price sanders myers long ross
foster o'connor o'brien hartley raman kumar patel singh`);

export const PLACES = multi(`
alava|vitoria|albacete|alicante|almeria|asturias|oviedo|avila|badajoz|baleares|palma|barcelona|burgos|caceres|cadiz|cantabria|santander|castellon|ciudad real|
cordoba|cuenca|girona|gerona|granada|guadalajara|guipuzcoa|gipuzkoa|san sebastian|donostia|huelva|huesca|jaen|la coruna|a coruna|leon|lerida|lleida|lugo|
madrid|malaga|murcia|navarra|pamplona|ourense|orense|palencia|las palmas|pontevedra|la rioja|logrono|salamanca|segovia|sevilla|soria|tarragona|tenerife|
teruel|toledo|valencia|valladolid|vizcaya|bizkaia|bilbao|zamora|zaragoza|ceuta|melilla|vigo|gijon|getafe|alcala de henares|mostoles|leganes|fuenlabrada|elche|
cartagena|jerez|marbella|ibiza|mallorca|menorca|lanzarote|fuerteventura|gran canaria|canarias|galicia|cataluna|catalunya|andalucia|aragon|extremadura|
castilla|castilla y leon|la mancha|euskadi|pais vasco|espana|portugal|francia|alemania|italia|reino unido|inglaterra|escocia|irlanda|estados unidos|mexico|
argentina|colombia|chile|peru|venezuela|ecuador|bolivia|uruguay|paraguay|cuba|brasil|canada|china|japon|india|rusia|marruecos|spain|france|germany|italy|
england|scotland|ireland|united kingdom|united states|brazil|japan|russia|morocco|netherlands|holanda|belgica|belgium|suiza|switzerland|austria|polonia|poland|
grecia|greece|turquia|turkey|suecia|sweden|noruega|norway|dinamarca|denmark|finlandia|finland|london|londres|paris|berlin|rome|roma|lisbon|lisboa|new york|
nueva york|los angeles|san francisco|chicago|boston|miami|buenos aires|mendoza|bogota|lima|santiago de chile|caracas|quito|montevideo|ciudad de mexico|
monterrey|tokyo|tokio|beijing|pekin|shanghai|delhi|mumbai|sydney|toronto|montreal|vancouver|amsterdam|brussels|bruselas|dublin|edinburgh|edimburgo|
manchester|milan|munich|vienna|viena|prague|praga|warsaw|varsovia|athens|atenas|istanbul|estambul|oporto|porto|florencia|venecia|napoles|la paz|santiago`);

export const ORGS = multi(`
mercadona|telefonica|movistar|iberdrola|endesa|naturgy|repsol|inditex|zara|mango|el corte ingles|corte ingles|carrefour|lidl|aldi|eroski|alcampo|caixabank|
la caixa|bbva|santander|banco santander|sabadell|bankinter|unicaja|abanca|ibercaja|kutxabank|openbank|ing|bankia|mapfre|mutua madrilena|renfe|iberia|vueling|
ryanair|air europa|correos|seur|mrw|glovo|cabify|wallapop|idealista|fotocasa|infojobs|vodafone|orange|jazztel|pepephone|securitas|prosegur|ferrovial|acciona|
sacyr|indra|amadeus|atresmedia|mediaset|prisa|real madrid|fc barcelona|atletico de madrid|adeslas|sanitas|asisa|dkv|quironsalud|vithas|ibm|bbc|nasa`);

export const ORG_HEADS = set(`banco grupo hospital clinica universidad universitat colegio instituto fundacion asociacion ayuntamiento ajuntament ministerio
consejeria diputacion cooperativa bodegas hotel restaurante farmacia academia escuela laboratorios talleres construcciones reformas inmobiliaria seguros
abogados asesoria gestoria consultora consultoria transportes autoescuela peluqueria gimnasio club editorial agencia bank group university college school
clinic foundation association institute ministry council restaurant studios labs`);

export const LAW_HEADS = set('ley real decreto reglamento directiva constitucion estatuto');

// Products and platforms kept as they are: they say what tool, not who.
export const KEEP = set(`elffuss claw code copiloto translator braid python javascript typescript java rust kotlin swift ruby php perl haskell scala elixir erlang
clojure lua dart matlab bash powershell sql postgresql postgres mysql sqlite mongodb redis docker kubernetes linux ubuntu debian fedora windows macos ios
ipados android chrome chromium firefox safari edge opera brave excel word powerpoint outlook onedrive teams zoom slack discord telegram whatsapp signal gmail
google microsoft apple amazon aws azure meta facebook instagram tiktok twitter linkedin youtube netflix spotify twitch reddit github gitlab bitbucket
wikipedia notion figma canva photoshop illustrator lightroom premiere blender unity unreal react vue angular svelte next nuxt node deno bun npm yarn pnpm
vite webpack tailwind bootstrap jquery django flask fastapi rails laravel spring express numpy pandas pytorch tensorflow keras jupyter colab xcode intellij
pycharm vim neovim emacs git webgpu webgl webassembly wasm html css json yaml markdown latex pdf bluetooth usb hdmi chatgpt openai anthropic gemini llama
mistral qwen deepseek gemma whisper ollama iphone ipad mac macbook imac pixel galaxy playstation xbox nintendo minecraft fortnite uber airbnb booking paypal
bizum visa mastercard amex stripe shopify wordpress wix desktop studio visual drive docs sheets maps cloud office copilot authorization bearer basic
ctrl shift alt cmd esc enter intro supr tab`);

export const WELL_KNOWN_FILES = set(`package.json package-lock.json yarn.lock tsconfig.json jsconfig.json readme.md license.md changelog.md contributing.md
index.html index.js index.ts main.py app.py main.js app.js server.js manage.py setup.py requirements.txt pyproject.toml cargo.toml cargo.lock go.mod go.sum
dockerfile docker-compose.yml docker-compose.yaml makefile vite.config.js vite.config.ts webpack.config.js next.config.js tailwind.config.js manifest.json
robots.txt sitemap.xml favicon.ico node.js vue.js next.js nuxt.js three.js d3.js chart.js express.js react.js angular.js`);

export const TITLE_BEFORE = /(?:^|[^\p{L}])(?:sr|sra|srta|d|dña|dna|don|doña|dona|dr|dra|prof|profa|mr|mrs|ms|miss|sir|señor|señora|señorita|senor|senora)\.?\s+$/iu;
export const PERSON_BEFORE = new RegExp('(?:^|[^\\p{L}])(?:me llamo|mi nombre es|se llama|se llamaba|llamad[oa]|soy|my name is|i am|i\'m|named|called|hola|hello|hi|hey|dear|querid[oa]|estimad[oa]|gracias|thanks|thank you'
  + '|mi (?:ex |ex-)?(?:jefe|jefa|madre|padre|herman[oa]|amig[oa]|novi[oa]|pareja|mujer|marido|espos[oa]|hij[oa]|prim[oa]|t[ií][oa]|abuel[oa]|vecin[oa]|compañer[oa]|soci[oa]|caser[oa]|cuñad[oa]|suegr[oa]|profesor[a]?|médic[oa]|abogad[oa])|mi ex'
  + '|my (?:boss|mother|mom|mum|father|dad|brother|sister|friend|boyfriend|girlfriend|partner|wife|husband|son|daughter|cousin|uncle|aunt|grandma|grandpa|neighbou?r|colleague|coworker|teacher|doctor|lawyer|landlord))'
  + ',?\\s+$', 'iu');
// In a code string, a data fence or a commit, the key whose value is a person's name: «"nombre": "…"», «name = …»,
// «git config user.name "…"», «Author: …».
export const NAME_KEY_BEFORE = /(?:^|[^\p{L}\p{N}_.])(?:(?:user|git|author|committer)\.)?(?:nombre(?:_?completo)?|nombres|apellidos?|name|full_?name|first_?name|last_?name|given_?name|family_?name|surname|display_?name|fullname|firstname|lastname|displayname|author|authors|autor|autora|committer|contact|contacto|cliente|customer|paciente|patient|empleado|empleada|employee|alumno|alumna|student|propietario|owner|titular|firma|signature|remitente|sender|destinatario|recipient)["'\]]?[ \t]*(?::|=>?)?[ \t]*["'`(\[]?[ \t]*$/iu;
// A relation before a name in lower case («mi hermano javi», «mi ex rodrigo», «my sister jess»), and a label with its
// colon («nombre: ximena», «paciente: rodrigo olazábal»).
export const REL_BEFORE = /(?:^|[^\p{L}])(?:mi|tu|su|my|your|his|her|our)\s+(?:ex\s+)?(?:jefe|jefa|madre|padre|mamá|mama|papá|papa|herman[oa]|amig[oa]|novi[oa]|pareja|mujer|marido|espos[oa]|hij[oa]|prim[oa]|t[ií][oa]|abuel[oa]|vecin[oa]|compañer[oa]|soci[oa]|caser[oa]|cuñad[oa]|suegr[oa]|sobrin[oa]|niet[oa]|ex|exmarido|exmujer|expareja|boss|mother|mom|mum|father|dad|brother|sister|friend|boyfriend|girlfriend|partner|wife|husband|son|daughter|cousin|uncle|aunt|grandma|grandpa|grandmother|grandfather|niece|nephew|neighbou?r|colleague|coworker|roommate|flatmate|ex)\s+$/iu;
export const LABEL_COLON_BEFORE = /(?:^|[^\p{L}])(?:nombres?|apellidos?|nombre completo|nombre y apellidos|apellidos y nombre|names?|surnames?|full name|first name|last name|paciente|patient|titular|cliente|alumn[oa]|interesad[oa]|firma)[ \t]*:[ \t]*$/iu;
export const SOY_BEFORE = /(?:^|[^\p{L}])(?:soy|i'm|i’m|i am|im)\s+$/iu;
// What follows a relation and is not a name: what the person is like, a verb, another relation («mi hermano mayor»,
// «mi madre tiene…», «mi ex marido», «my sister has…»).
export const NOT_A_NAME = set(`mayor menor pequeño pequeña pequeno pequena mediano mediana gemelo gemela mellizo melliza actual anterior favorito favorita
biologico biologica adoptivo adoptiva materno materna paterno paterna politico politica directo directa intimo intima difunto difunta fallecido
fallecida enfermo enferma autista adolescente bebe recien querido querida marido mujer novio novia pareja jefe jefa madre padre hermano hermana hijo hija
primo prima tio tia abuelo abuela vecino vecina amigo amiga compañero compañera socio socia casero casera cuñado cuñada suegro suegra sobrino sobrina nieto
nieta ex es era fue esta estaba estuvo sea son eran fueron tenia tuvo dice dijo decia quiere queria puede podia debe debia vivia trabajaba estudia sabe
sabia cree creia piensa pensaba hace hizo hacia va iba viene vino venia sale salio llega llego llegaba come bebe duerme juega habla hablaba llama llamo
llamaba anda sigue acaba empezo empieza murio fallecio enfermo lleva llevaba ha han habia tambien siempre nunca todavia ahora ayer hoy
has had is was will would can could does did says said wants wanted lived worked thinks thought keeps kept loves loved hates hated told asked just
also always never still older younger little big twin late passed died lives works got gets went goes`);
// «my name is …» in the languages a visitor may write in. Chinese and Japanese, written without spaces, are in
// NAME_TRIGGER_CJK (anonymize.js takes the run of letters after them).
export const NAME_TRIGGER_BEFORE = /(?:^|[^\p{L}])(?:me llamo|mi nombre es|se llama|se llamaba|my name is|my name's|je m['’]appelle|mon nom est|ich heiße|ich heisse|mein name ist|mi chiamo|il mio nome è|me chamo|meu nome é|o meu nome é|меня зовут|اسمي|שמי|제 이름은)\s+$/iu;
export const NAME_TRIGGER_CJK = /(?:我叫|我的名字是|我名叫|私の名前は|わたしの名前は|僕の名前は)[ \t]*/gu;
// A title written in lower case before a name in lower case: an abbreviation with its dot («el dr. goñi», «la sra.
// etxeberria») takes any word; the whole word («el doctor alonso») only a listed first name or surname («el señor tiene
// razón» is not a name).
export const TITLE_ABBR_BEFORE = /(?:^|[^\p{L}])(?:sr|sra|srta|dr|dra|prof|profa|mr|mrs|ms|dña|dª)\.\s+$/iu;
export const TITLE_WORD_BEFORE = /(?:^|[^\p{L}])(?:doctor|doctora|señor|señora|señorita|senor|senora|don|doña|dona|profesor|profesora|mister|miss)\s+$/iu;
// Words after a name of unknown words («je m'appelle françois dupont et…»): where the name ends. Function words and
// the verbs that usually follow a name, in the languages above.
export const AFTER_NAME = set(`et est und ist e è ed ma mais aber mas ou oder o je j ich io eu ja nicht non pas qui che il le les der die das à au aux im am
um da do di du von porque pero tengo soy vivo estoy trabajo estudio nací naci tiene vive trabaja and i im from live lives work works am have has
wohne bin habe sono ho abito moro tenho sou trabalho estou je suis j'ai j'habite habite travaille`);
// The labels of a form, an identity card or a CV written in capitals: never part of a name, and NAME_LABELS say a name
// follows («APELLIDOS ARRIZABALAGA ETXEBERRIA NOMBRE ZURIÑE»).
export const NAME_LABELS = set('nombre nombres apellido apellidos name names surname surnames forename forenames');
export const CAPS_LABELS = set(`nombre nombres apellido apellidos primer segundo name names surname surnames forename forenames given first last full
sexo sex nacionalidad nationality nacimiento birth fecha date validez valid expiry expires caducidad documento document nacional national identidad
identity dni nie nif cif nss ssn id num no numero number idesp esp domicilio address direccion lugar place expedicion issue issued issuing pasaporte
passport firma signature titular holder cv curriculum vitae tel telefono movil phone email correo mail iban cp edad age estado civil profesion
occupation equipo soporte`);
// Everyday words, never a name by themselves even in capitals («INFORME DE ALTA», «EXPERIENCIA LABORAL», «NULL POINTER
// EXCEPTION», «SELECT DISTINCT», «NECESITO AYUDA URGENTE»), and never carried to the rest of a conversation in lower case
// from a capitalized name they were part of («la Sagrada Familia» does not make every «familia» a name). A listed first
// name or surname is still one (anonymize.js checks those first).
export const COMMON = set(`
informe informes alta altas ingreso ingresos servicio servicios unidad unidades planta consulta consultas urgencias urgencia hospital hospitales
hospitalario hospitalaria clinico clinica clinicos clinicas diagnostico diagnosticos diagnostica principal principales secundario secundaria
secundarios juicio antecedentes antecedente personales personal familiares medicos medicas medico medica quirurgicos quirurgico alergias alergia
conocidas conocida medicamentosas tratamiento tratamientos habitual habituales actual actuales enfermedad enfermedades motivo motivos exploracion
exploraciones fisica fisico complementaria complementarias complementario pruebas prueba analitica analiticas evolucion recomendaciones
recomendacion terapeutico terapeutica orientacion anamnesis resultados resultado hallazgos observaciones observacion comentarios comentario
procedimiento procedimientos intervencion intervenciones cirugia cirugias tecnica tecnicas tecnico tecnicos anestesia pronostico seguimiento
revision revisiones control controles proxima proximo cita citas centro centros salud atencion primaria especializada doctor doctora enfermeria
cardiologia neurologia pediatria oncologia psiquiatria psicologia traumatologia ginecologia obstetricia urologia dermatologia oftalmologia
radiologia medicina interna general generales familia family familiar varon mujer hombre anos ano edad sexo peso talla tension arterial frecuencia
cardiaca cardiaco temperatura dolor toracico abdominal fiebre tos disnea cardiopatia isquemica hipertension diabetes mellitus tipo tipos carcinoma
ductal infiltrante tumor tumores cancer neoplasia maligna maligno benigna benigno cronica cronico aguda agudo insuficiencia renal respiratoria
fractura trastorno trastornos bipolar depresivo depresion ansiedad episodio maniaco infeccion neumonia vih sida hepatitis covid ictus infarto
miocardio epoc asma obesidad dislipemia alzheimer demencia esquizofrenia autismo epilepsia migrana embarazo parto ecografia radiografia analisis
sangre orina receta recetas medicamento medicamentos farmaco dosis comprimidos pastillas cada horas dias semanas meses
experiencia experiencias laboral laborales profesional profesionales formacion academica academico academicas estudios idiomas idioma habilidades
competencias competencia digitales digital conocimientos informaticos informatica perfil sobre contacto contactos referencias referencia proyectos
proyecto destacados destacado cursos curso certificaciones certificacion certificados certificado publicaciones voluntariado intereses aficiones
logros premios otros meritos carnet conducir disponibilidad inmediata jefe jefa obra obras director directora gerente responsable coordinador
coordinadora tecnica analista desarrollador desarrolladora ingeniero ingeniera ingenieria administrativo administrativa auxiliar comercial ventas
dependiente camarero camarera cocinero cocinera profesor profesora maestro maestra alumno alumna estudiante practicas becario becaria
work experience experiences education skills skill technical soft summary profile key achievements achievement certifications languages
references reference available upon request projects project interests hobbies awards award volunteer volunteering contact details information
career objective objectives employment history qualifications qualification training courses course
contrato contratos arrendamiento alquiler compraventa clausula clausulas estipulaciones reunidos exponen manifiestan acuerdan acuerdo acuerdos
condiciones condicion particulares legal terminos politica privacidad juzgado juzgados primera instancia instruccion sentencia auto demanda
recurso ordinario abreviado fallo hechos fundamentos derecho derechos solicita suplica otrosi notificacion resolucion expediente registro acta
orden reunion asistentes ruegos agencia tributaria declaracion renta modelo impuesto impuestos iva irpf nomina nominas salario base cotizacion
retencion liquido percibir devengos deducciones trabajador trabajadora categoria puesto periodo liquidacion recibo presupuesto subtotal descuento
descuentos cantidad descripcion unidades precio precios unitario forma pago pagos vencimiento transferencia bancaria bancario certificado
confidencial borrador copia original urgente urgentes privado privada publico publica oficial anexo
null nil none undefined true false nan error errors warning warnings warn info debug trace fatal critical exception exceptions pointer stack
overflow segmentation fault core dumped syntax value values key keys index out range bounds memory timeout connection refused reset closed denied
access permission permissions forbidden unauthorized found bad request requests internal server servers gateway service unavailable method allowed
conflict created accepted success successful failed failure fail passed todo fixme deprecated select distinct insert into update delete where
group order having limit offset join inner outer left right full cross union primary foreign references constraint unique default create alter drop
table tables view database schema begin commit rollback transaction case when else end and like between exists asc desc count sum avg min max
get post put patch head options http https api json xml url uri uuid utf ascii unicode file files directory folder path root admin administrator
login logout signup signin sign submit cancel save edit remove download upload print exit quit restart build deploy install upgrade settings
menu search replace previous forward page home enter escape space delete caps lock scroll function return void int string char bool float double
public private protected static final const var class interface abstract async await import export package module main readme changelog license
debug release production staging test tests testing
llamo llama llaman llamas llamamos quiero necesito ayuda ayudame urgente funciona funcionan sirve puedo puede podemos tengo tiene tenemos hacer hago saber entiendo entender otra vez
igual sale salen super gratis oferta ofertas rebajas cuidado peligro prohibido prohibida entrada salida abierto abierta cerrado cerrada libre
ocupado completo agotado vendido disponible reservado gracias feliz cumpleanos navidad enhorabuena bienvenido bienvenida bienvenidos atencion fin
need want urgent important asap free sale danger caution notice attention draft final version breaking news alert emergency open sold
guerra war revolucion revolution teoria theory torre tower casa house iglesia church catedral cathedral museo museum palacio palace castillo castle
puente bridge plaza square parque park calle street avenida avenue barrio negro black blanco white rojo red azul blue verde green amarillo yellow
gris grey gray uno dos tres cuatro cinco seis siete ocho nueve diez one two three four five six seven eight nine ten seasons estaciones
francesa frances espanola americana americano mexicana mexicano inglesa alemana italiana portuguesa china japonesa rusa civil mundial world
sagrada santa grande great little big small pequeno pequena nuevo nueva old viejo vieja
oficina trabajo clase gimnasio universidad uni colegio insti instituto empresa pueblo equipo grupo tienda bar facultad academia escuela club
parroquia comunidad urbanizacion piso edificio curro peluqueria panaderia farmacia guarderia`);
// A word after @ that is code, not a person's handle: decorators and annotations («@Override», «@property»,
// «@app.route»), CSS at-rules («@media»), doc tags («@param»). And package scopes, before their «/» («@types/node»).
export const AT_WORDS = set(`media import keyframes font-face supports layer container property page charset namespace counter-style font-feature-values
tailwind apply screen variants use include mixin extend each if else return function forward debug warn error content at-root override overload
deprecated test autowired transactional staticmethod classmethod dataclass component injectable input output entity table column id getmapping
postmapping putmapping deletemapping patchmapping requestmapping restcontroller controller service repository bean configuration
springbootapplication functionalinterface suppresswarnings safevarargs param returns throws type typedef example see since abstractmethod
cached_property lru_cache cache wraps contextmanager validator ngmodule viewchild hostlistener directive pipe app.route app.get app.post router.get
pytest.fixture pytest.mark.parametrize pytest.mark property.setter dataclasses.dataclass functools.wraps functools.lru_cache`);
export const NPM_SCOPES = set(`types babel angular vue nestjs testing-library mui emotion reduxjs tanstack sveltejs vitejs rollup typescript-eslint eslint
storybook aws-sdk google-cloud azure prisma supabase trpc next remix-run astrojs nuxt nuxtjs tailwindcss fortawesome fontsource capacitor ionic
react-native expo apollo graphql-tools octokit sentry playwright jest huggingface xenova mediapipe tensorflow anthropic-ai openai radix-ui headlessui
heroicons floating-ui vercel netlify cloudflare firebase stripe solidjs preact lit webcomponents material ngrx chakra-ui mantine uiw codemirror lezer
tiptap vueuse pinia biomejs swc esbuild parcel webassemblyjs`);
// The words before a person's name in a report, a form, a letter or a court paper («PACIENTE:», «TITULAR:», «Firma:»,
// «Nombre del paciente:», «Apellidos y nombre:», «el cliente», «D./Dña.», «Estimado/a»): the words in capitals after
// them are that person's name.
export const PERSON_LABEL_BEFORE = /(?:^|[^\p{L}])(?:pacientes?|patient|titular|holder|firma|firmado(?:\s+por)?|signed(?:\s+by)?|cliente|customer|client|interesad[oa]|solicitante|applicant|demandante|demandad[oa]|acusad[oa]|denunciante|denunciad[oa]|investigad[oa]|asegurad[oa]|tomador(?:a)?|beneficiari[oa]|alumn[oa]|estudiante|student|emplead[oa]|employee|trabajador(?:a)?|propietari[oa]|arrendador(?:a)?|arrendatari[oa]|inquilin[oa]|deudor(?:a)?|fallecid[oa]|causante|testigo|médic[oa]|medic[oa]|doctor(?:a)?|enfermer[oa]|nombres?(?:\s+(?:del?|de\s+la)\s+\p{L}+)?|apellidos?|nombre\s+y\s+apellidos|apellidos\s+y\s+nombre|nombre\s+completo|names?|surnames?|forenames?|full\s+name|name\s+of\s+\p{L}+|estimad[oa]s?(?:\/[oa]s?)?|querid[oa]s?(?:\/[oa]s?)?|dear|attn\.?|a\/a|d\.\/d(?:ña|na|ª)\.?)[ \t]*:?[ \t]*$/iu;
// The line before a signature («Un saludo,», «Gracias,», «Best regards,»).
export const SIGN_OFF = /^[ \t>*_-]*(?:un\s+(?:saludo|abrazo|beso|cordial\s+saludo|fuerte\s+abrazo)|saludos(?:\s+cordiales)?|atentamente|cordialmente|gracias|muchas\s+gracias|besos|abrazos|hasta\s+pronto|nos\s+vemos|best(?:\s+(?:regards|wishes))?|regards|kind\s+regards|warm\s+regards|cheers|thanks|thank\s+you|many\s+thanks|sincerely|yours(?:\s+(?:truly|sincerely))?|love|take\s+care)[ \t]*[,.!]?[ \t]*$/iu;
// The labels of a transcript that are a role, not a person.
export const SPEAKER_ROLES = set(`usuario usuaria user asistente assistant bot sistema system agente agent ia ai modelo model entrevistador entrevistadora
entrevistado entrevistada interviewer interviewee moderador moderadora moderator host guest invitado invitada narrador narradora narrator presentador
presentadora speaker hablante cliente client customer vendedor vendedora soporte support operador operadora operator tu yo you me q a p r`);
// The head of a table's column of people (anonymize.js tableCells): its cells are names. «Nombre» or «Name» only next
// to a column that only people have («| Nombre | Apellido | Teléfono |»), not in a table of products.
const PEOPLE = /^(?:apellidos?|nombre y apellidos|apellidos y nombre|nombre completo|full name|surname|last name|first name|clientes?|pacientes?|alumn[oa]s?|invitad[oa]s?|contactos?|emplead[oa]s?|titular|soci[oa]s?|participantes?|asistentes?|personas?|guests?|attendees?|employees?|customers?|patients?|students?|contacts?|members?|miembros?|propietari[oa]s?|inquilin[oa]s?|vecin[oa]s?|jugador(?:a|es|as)?|players?)$/;
const PERSONISH = /^(?:apellidos?|telefonos?|movil|moviles|phone|email|e-mail|correo|dni|nif|nie|edad|age|direccion|address|cumpleanos|birthday|nacimiento|fecha de nacimiento|cargo|puesto|whatsapp|curso|clase)$/;
export const PEOPLE_HEAD = (h, all) => PEOPLE.test(h) || (/^(?:nombres?|names?)$/.test(h) && all.some((x) => PERSONISH.test(x)));
// A mail's header at the start of its line («Para: Ximena», «De: RODRIGO OLAZÁBAL», «To:», «From:», «CC:»).
export const HEADER_BEFORE = /^[ \t>*_-]*(?:para|de|to|from|cc|cco|bcc|destinatari[oa]s?|remitente)[ \t]*:[ \t]*$/iu;
// Mail services an address may be written with and no ending («zuri.etxe@gmail»), and the ending they get in its key.
export const MAIL_PROVIDERS = { gmail: 'gmail.com', googlemail: 'googlemail.com', hotmail: 'hotmail.com', outlook: 'outlook.com', yahoo: 'yahoo.com',
  icloud: 'icloud.com', proton: 'proton.me', protonmail: 'protonmail.com', gmx: 'gmx.com', live: 'live.com', msn: 'msn.com', yandex: 'yandex.com' };
export const EMPLOY_BEFORE = /(?:^|[^\p{L}])(?:(?:trabajo|trabajaba|trabajé|trabaje|trabajamos|curro|curramos|empecé|entré)\s+(?:en|para)|(?:work|works|worked|working|intern|interned|interning)\s+(?:at|for)|join|joined|joining|(?:mi|nuestra|tu|su)\s+empresa|(?:my|our|your|their)\s+(?:company|employer|client)|empresa|cliente|proveedor|company|client|employer):?\s+$/iu;
export const PLACE_PREP_BEFORE = /(?:^|[^\p{L}])(?:en|de|desde|hacia|a|para|por|in|from|to|at|near)\s+$/iu;
export const ORG_SUFFIX_AFTER = /^,?[ \t]*(S\.[ ]?L\.(?:[ ]?U\.)?|S\.[ ]?A\.(?:[ ]?U\.)?|S\.[ ]?Coop\.|SLU|SAU|SL|SA|Inc\.?|Ltd\.?|LLC|L\.L\.C\.|GmbH|AG|Corp\.?|Co\.(?![ \t]+(?!Ltd|Inc|LLC|Limited)\p{Lu})|PLC|plc|B\.V\.|BV|N\.V\.|NV|SAS|S\.p\.A\.|SpA|SRL|S\.R\.L\.)(?![\p{L}\p{N}])/u;

export const TLDS = 'com|es|org|net|io|ai|dev|app|eu|uk|de|fr|it|pt|nl|be|ch|at|us|ca|mx|ar|cl|co|pe|uy|br|info|biz|me|tv|cat|gal|eus|edu|gov|tech|site|online|store|shop|xyz|cloud|blog|news|page|link|live|pro';
export const EXTS = 'pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|txt|md|csv|tsv|json|ya?ml|toml|ini|cfg|conf|log|xml|html?|css|scss|js|mjs|cjs|jsx|ts|tsx|py|ipynb|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|ps1|bat|sql|db|sqlite|png|jpe?g|gif|webp|heic|svg|bmp|tiff?|mp3|wav|m4a|ogg|flac|mp4|mov|avi|mkv|webm|zip|rar|7z|tar|gz|tgz|dmg|exe|msi|apk|ipa|pem|crt|p12|pfx|gguf|onnx|bin|safetensors|wasm|eml|msg|ics|vcf|epub|psd';
export const IBAN_LEN = { ES: 24, DE: 22, FR: 27, IT: 27, PT: 25, GB: 22, NL: 18, BE: 16, IE: 22, CH: 21, AT: 20, LU: 20, PL: 28, SE: 24, DK: 18, FI: 18, NO: 15, GR: 27, AD: 24, MC: 27, MT: 31, CY: 28, CZ: 24, SK: 24, SI: 19, HR: 21, HU: 28, RO: 24, BG: 22, LT: 20, LV: 21, EE: 20, IS: 26, LI: 21, SM: 27, VA: 22 };
export const MONTHS = { enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12, ene: 1, abr: 4, ago: 8, dic: 12 };
