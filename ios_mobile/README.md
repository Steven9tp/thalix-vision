# Thalix Vision para iPhone / iPad (`ios_mobile/`)

Aplicación nativa de **Thalix Vision** para iOS 15+ y iPadOS 15+ con:
- Inicio de sesión, auto-registro (`Crear cuenta`) y `Guardar credenciales` (sin auto-login).
- Descubrimiento automático de la PC Madre en red local (UDP `:8084` + escaneo LAN).
- Panel completo (`/mobile`) para ver pantallas, controlar TVs y revisar stock.
- **Transmisión nativa de pantalla completa + audio de apps** en segundo plano mediante **ReplayKit (`ThalixBroadcastExtension`)**, codificación H.264 por hardware (`VideoToolbox`) y envío directo por **UDP `:8085`** al SFU Rust de Thalix Vision.

---

## Opción 1 — Instalar el `.ipa` en iPhone desde Windows (sin Mac)

1. Descarga **`Thalix_Vision_iPhone.ipa`** desde [GitHub Releases](https://github.com/Steven9tp/thalix-vision/releases).
2. Instala **[Sideloadly](https://sideloadly.io/)** (Windows) o **[AltStore](https://altstore.io/)** en tu PC.
3. Conecta el iPhone por cable USB a la PC y confía en el equipo.
4. Arrastra `Thalix_Vision_iPhone.ipa` a Sideloadly, ingresa tu Apple ID y pulsa **Start**.
5. En el iPhone ve a **Ajustes → General → VPN y gestión de dispositivos**, selecciona tu Apple ID y pulsa **Confiar**.
6. Abre **Thalix Vision**, inicia sesión y toca **Compartir pantalla** (en la ventana del sistema selecciona **Thalix Vision → Iniciar transmisión**).

> Nota: Con un Apple ID gratuito las apps instaladas por Sideloadly/AltStore se renuevan cada 7 días. Con una cuenta Apple Developer (o distribución empresarial / TestFlight) no caducan cada 7 días.

---

## Opción 2 — Compilar y firmar en Mac con Xcode

```bash
brew install xcodegen
cd ios_mobile
xcodegen generate
open ThalixVision.xcodeproj
```

1. En Xcode selecciona tu **Team** de desarrollo tanto en el target `ThalixVision` como en `ThalixBroadcastExtension`.
2. Conecta el iPhone y pulsa **Run (⌘R)** o **Product → Archive** para subir a TestFlight / App Store.
