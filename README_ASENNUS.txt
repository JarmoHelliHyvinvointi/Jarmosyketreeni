SYKETREENI PRO v1.9 – ASENNUS JA KÄYTTÖÖNOTTO

PAKETIN TIEDOSTOT
- index.html
- app.js
- styles.css
- config.js

TÄRKEÄÄ ENNEN GITHUBIIN SIIRTOA
1. Avaa Supabase-projektissa Project Settings / API (tai Data API -asetukset).
2. Kopioi Project URL ja Publishable key.
3. Avaa config.js ja lisää arvot lainausmerkkien sisään:
   window.SYKETREENI_SUPABASE_URL = 'https://OMA-PROJEKTI.supabase.co';
   window.SYKETREENI_SUPABASE_KEY = 'sb_publishable_...';
   ÄLÄ KÄYTÄ Secret key- tai service_role-avainta.
4. Supabase-projektin Data API pitää olla käytössä ja public-skeeman taulu workouts API:n saavutettavissa. Aiemmassa kuvassasi näkyi API DISABLED -merkintä. Tämä pitää selvittää/ottaa käyttöön Supabasen Data API -asetuksista ennen sovelluksen pilvitallennuksen testausta.
5. Authentication / URL Configuration: lisää GitHub Pages -osoitteesi Site URL- ja Redirect URLs -kohtiin, esim. https://jarmohellihyvinvointi.github.io/Jarmosyketreeni/ (tarkista oman repositoriosi tarkka osoite).
6. Authentication / Providers / Email: varmista, että Email on käytössä. Magic link -kirjautuminen lähettää kirjautumislinkin sähköpostiin.
7. Lataa neljä tiedostoa GitHub-repositorion juureen ja korvaa vanhat tiedostot. Tee ensin GitHubissa nykyisistä tiedostoista varmuuskopio/commit.

KÄYTTÖ
- Kirjautuminen tehdään sähköpostiin lähetettävällä linkillä.
- Vain Bluetooth-sykemittarilla kerättyä oikeaa sykedataa sisältävä, normaalisti loppuun tehty treeni voidaan hyväksyä tallennettavaksi.
- Simulaatiot eivät ole tallennettavissa.
- Punaisella Lopeta-painikkeella keskeytetty treeni hylätään eikä sitä tallenneta.
- Tulossivulla käyttäjä painaa Tallenna treeni tai Älä tallenna.
- Jos pilviyhteys puuttuu, hyväksytty treeni jää kyseisen selaimen paikalliseen odotusjonoon ja yritetään synkronoida kirjautumisen yhteydessä.

RAJOITUKSET / TESTAUS
Tämä on ensimmäinen v1.9-toteutus. Testaa ensin yhdellä laitteella testitreenillä. Varmista Supabasen RLS-käytännöt ennen oikeiden treenitietojen tallentamista. Sovellus ei tallenna profiilin ikää/painoa Supabaseen. Paikallinen odotusjono on laitekohtainen. Varmuuskopioi treenihistoria säännöllisesti.
