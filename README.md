# Camila en llamada de Discord

Esto es solo el oído y la boca de Camila en el canal de voz. La Camila de
verdad (memoria, modos, voz Piper mexicana) sigue en la compu de Mole; este host
gratis entra a la llamada, escucha y reproduce lo que ella responde.

## Montarlo gratis en FadeHost (sin tarjeta, sin renovar)

1. Entra a https://www.fadehost.com/discord-bot-hosting/ y crea tu cuenta
   (con Discord, GitHub o Google). No pide tarjeta.
2. En el panel toca **Bots → Host a bot**.
3. Elige **Discord bot** y luego **Upload your code**.
4. Sube el ZIP de esta carpeta.
5. En **Name** escribe:

```text
Camila Voz
```

6. En **Discord bot token** pega SOLO el token de Camila, sin escribir
   `Bot` antes. Es el mismo token que ya pegaste en la caja segura de
   Mole, pero aquí va sin `Bot `. **No restablezcas el token**: si lo
   restableces, también se muere el que tiene Mole y hay que pegarlo otra
   vez en los dos lados.
7. En **Environment variables** agrega esta, con el valor que te da Mole:

```text
CAMILA_RELAY_SECRET
```

8. Toca **Deploy** y espera a que la consola diga:

```text
Camila voz host listo como Camila#9816.
Camila voz host: relay conectado con Camila.
```

9. En Discord solo métete al canal de voz **General**. Si eres Angel o
   Brandon, Camila entra sola y saluda hablando, sin comando y sin frase
   exacta. También entiende invitaciones naturales como «Cami ven»,
   «vente conmigo», «estoy en llamada» o «pásate para acá»; si todavía no
   estás en voz, queda invitada y entra en cuanto entres tú. Para que
   salga dile natural «Cami, salte» o «cuelga»; si le dices «no entres»,
   no vuelve sola hasta que salgas de voz y entres otra vez.

## Plan B: Wispbyte (512 MB, sin tarjeta)

Si FadeHost falla: https://wispbyte.com — crea cuenta, servidor gratis
Node.js, sube estos archivos, pon las mismas dos variables
(`DISCORD_TOKEN` solo el token y `CAMILA_RELAY_SECRET`) y dale Start.
Ojo: hay que entrar a su panel una vez cada 14 días o apagan el servidor
(no lo borran).

## Seguridad, honesto

- El token va SOLO en la variable secreta del host. Nunca en el código,
  nunca en el chat.
- Quien opera el host podría en teoría leer el token de su servidor.
  FadeHost dice guardarlo cifrado y enmascarado, pero es un tercero: si
  algún día desconfías, restablece el token en Discord y pégalo de nuevo
  en el host y en la caja segura de Mole (`Bot ` + token ahí).
- El relay entre el host y Camila va firmado con `CAMILA_RELAY_SECRET`:
  sin ese secreto nadie puede hacerse pasar por el host ni por Angel.

## Actualizacion 2026-12-24 noche: chat + multiusuario + latencia
- El host tambien reenvia el chat (servidor y DM) por el relay firmado:
  Camila responde al instante por gateway, sin polling REST ni depender
  del token del conector seguro. Identidad Angel/Brandon solo por ID.
- Llamada con varios: escucha y responde a cada quien; que hable otro
  ya no cancela la respuesta de los demas. Entra sola con cualquiera
  que entre a voz (salvo dormida o si le dijeron que saliera).
- Silencio para cerrar turno: 550 ms.
