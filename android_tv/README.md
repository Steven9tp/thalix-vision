# Thalix Vision TV — App para Smart TV TCL (Android TV / Google TV)

Aplicación Android TV nativa diseñada para abrirse con un solo clic desde el menú de inicio de tu **TCL 32S5K**, buscar automáticamente tu PC Servidor Principal en la red local, recordar la sesión del usuario con rol **TV** (sin pedir contraseña cada vez) y manejarse con las flechas / OK del control remoto.

## Cómo compilar el archivo instalador `.apk`

En esta PC no estaban instalados Android Studio / Android SDK ni Java JDK, por eso el proyecto fuente completo quedó listo en esta carpeta (`android_tv/`) para compilar `ThalixVisionTV.apk` en pocos pasos:

1. Descarga e instala **Android Studio** (incluye JDK y Android SDK): https://developer.android.com/studio
2. Abre Android Studio y selecciona **Open** → elige la carpeta:
   `C:\Users\allpatech.ec\.gemini\antigravity\scratch\pantalla-control\android_tv`
3. Espera a que termine la sincronización automática de Gradle y luego ve al menú:
   **Build → Build Bundle(s) / APK(s) → Build APK(s)**
4. Android Studio generará el archivo APK en:
   `android_tv\app\build\outputs\apk\debug\app-debug.apk` (puedes renombrarlo a `ThalixVisionTV.apk`).

*(También puedes compilar desde consola si ya tienes Android SDK + JDK 17 instalados ejecutando `gradle assembleDebug` dentro de `android_tv/`).*

## Cómo instalarla en tu TV TCL 32S5K

1. En el Administrador de **Thalix Vision** (PC), crea un usuario con rol **TV (Solo proyección)** en **Ajustes → Administrar Usuarios** (o usa el usuario por defecto `tv` / contraseña `thalix2026`).
2. Copia `ThalixVisionTV.apk` a una memoria USB (o envíalo con *Send Files to TV*).
3. En la TCL 32S5K habilita instalar aplicaciones de fuentes desconocidas y abre el `.apk`.
4. Abre **Thalix Vision TV**, inicia sesión una sola vez con tu usuario `tv`: la sesión quedará guardada durante 30 días y se conectará en pantalla completa automáticamente.
   - Con el control remoto: **Flechas + OK** amplían o cambian de pantalla; **Atrás** vuelve a la cuadrícula; **Menú** (o mantener presionado **Atrás**) abre los ajustes de IP/puerto del servidor.

## Acceso alternativo sin instalar APK (celulares o navegadores)

El enlace web sigue activo en tu red:
- `http://<IP_DEL_SERVIDOR>:8080/tv/<CODIGO>` (o `http://<IP_DEL_SERVIDOR>:8080/tv`)
