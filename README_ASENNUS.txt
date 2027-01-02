SYKETREENI PRO v1.9.2 – PÄIVITYS

Sisältö:
- index.html
- app.js
- styles.css
- config.js

Päivitys GitHub Pagesiin:
1. Ota nykyisistä GitHub-tiedostoista varmuuskopio.
2. Korvaa GitHub-repositoriossa nämä neljä tiedostoa uusilla.
3. Säilytä config.js:n nykyiset Supabase-asetukset. ZIP-paketin config.js on mukana nykyisestä v1.9.1-asennuksesta.
4. Odota GitHub Pagesin päivitystä ja avaa sovellus selaimessa Ctrl+F5 (Windows).

Muutokset v1.9.2:
- Sykkeen alla näkyy SIMULAATIOTREENI tai SYKEVYÖ YHDISTETTY.
- Tallennuspainike lukitaan tallennuksen ajaksi ja onnistumisen jälkeen, jotta samaa treeniä ei voi vahingossa tallentaa kahdesti.
- Tulosten latauspainikkeen nimi on muutettu muotoon "Lataa tulokset", jotta se erottuu treenin pilvitallennuksesta.
- Treenihistoriassa on Poista treeni -toiminto. Poisto vaatii vahvistuksen.

Huomio:
Poistaminen edellyttää, että Supabasen workouts-taulun käyttäjäkohtainen DELETE RLS -käytäntö on edelleen käytössä. Aiemmassa asetuksessamme se oli luotu.
