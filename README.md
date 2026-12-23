# Thalix Vision

Sistema multiplataforma de monitoreo de pantallas en tiempo real, proyección en TV y seguimiento de progresión **PnL** por usuario, compuesto por **3 aplicaciones independientes** (PC Windows, Android TV y Android Celular) con separación estricta de roles (`Administrador`, `Cliente` y `TV`).

---

## Entregables compilados incluidos (`dist/`)

| Plataforma | Archivo | Rol / Función |
| :--- | :--- | :--- |
| **Windows PC** | `dist/Instalar_Thalix_Vision.exe` | Instalador unificado para **Administrador** (servidor + panel de control) y **Cliente** (transmisión de pantalla + APIs propias). |
| **Android TV** | `dist/Thalix_Vision_TV.apk` | Visor **solo lectura** para televisores controlado con control remoto y acceso por clave. |
| **Android Celular** | `dist/Thalix_Vision_Movil.apk` | App móvil para **Cliente** (compartir pantalla del teléfono + PnL) y **Administrador** (control de pantallas, TVs, equipos y usuarios). |

---

## Arquitectura general y roles

```mermaid
flowchart LR
    PC["PC Cliente / Admin\n(agent.py + thalix_app.py)"] -- "WebSocket /ws/agent\n(frames + estado)" --> SRV["Servidor Central Thalix Vision\n(FastAPI + Uvicorn :8080)"]
    MOB["Celular Android\n(ScreenShareService + WebView)"] -- "WebSocket /ws/agent\nHTTP /api/*" --> SRV
    SRV -- "WebSocket /ws/master" --> ADM["Panel Administrador\n(PC / Web / Móvil)"]
    SRV -- "WebSocket /ws/tv\n(solo lectura)" --> TV["Android TV\n(Cuadrícula / Enfoque 15s / Fija)"]
    API["APIs PnL externas\n(propias por usuario)"] -- "Polling aislado\npor PC/usuario" --> SRV
```

- **Administrador (`admin`)**: Puede encender/apagar el servidor desde la app o conectarse a otro servidor, aceptar/rechazar equipos, controlar la proyección en TV (cuadrícula, enfoque 15 s o pantalla fija prioritaria), generar/editar/revocar claves de TV, gestionar usuarios/roles, proyectar su propia pantalla y configurar APIs PnL.
- **Cliente (`client`)**: Se conecta al servidor en la red local, comparte su pantalla (PC o celular), consulta su estado y configura **sus propias APIs PnL** sin poder acceder a funciones administrativas ni a datos de otros equipos.
- **TV (`tv` — solo lectura)**: Se vincula mediante clave de un solo uso o clave multi-TV generada por el Administrador; solo visualiza pantallas y gráficas PnL, ignorando cualquier mensaje de control en `/ws/tv`.

---

## Cómo está hecha cada aplicación

### 1. Aplicación de Escritorio Windows (`Instalar_Thalix_Vision.exe`)
- **Tecnologías**: Python 3.12, FastAPI, Uvicorn, WebSockets, MSS + Pillow (captura optimizada de pantalla), `pystray` (icono en bandeja del sistema), PyInstaller (`build/ThalixVision.spec`) e Inno Setup 6 (`build/ThalixVisionInstaller.iss`).
- **Archivos principales**:
  - `app_launcher/thalix_app.py`: Lanzador local (`127.0.0.1:8099`), ciclo de vida del servidor embebido y agente, ventana compacta de login (`940×550`) con perfil aislado de Edge (`edge_profile`), bandeja del sistema y proxy local para credenciales y APIs PnL del equipo.
  - `app_launcher/ui.html`: Login oscuro full-bleed con guardado opcional de credenciales y panel **Cliente** monocromo (`Mi PC`, `Ajustes` con sub-pestañas `Servidor`, `Equipo y calidad`, `Mis APIs`, `Sistema`, y `Perfil`).
  - `server/main.py` y `server/auth.py`: Servidor central FastAPI, autenticación con PBKDF2 y sesiones `HttpOnly`, gestión de WebSockets (`/ws/agent`, `/ws/master`, `/ws/tv`), temporizador de retorno automático a 15 s en TV, modo pantalla fija, reinicio general (`POST /api/system/reset`) y motor PnL aislado por usuario/equipo.
  - `server/static/master.html`, `master.js`, `login.html`, `styles.css`: Panel **Administrador** con barra lateral colapsable, buscador, tarjetas KPI, cuadrícula configurable, visor HD zoom, sección **TV y Celular**, **Equipos y Usuarios**, y **Ajustes** dividido en `Servidor`, `Mi pantalla` (incluye `Mis APIs`), `API PnL` y `Sistema y cuenta` (`Empezar desde cero`).
  - `agent/agent.py`: Agente ligero de captura de pantalla con reconexión automática, presets de calidad (`fast`, `balanced`, `ultra`) y autenticación por `device_token`.
- **Comportamiento de inicio**: Siempre inicia limpio en la pantalla de **Iniciar Sesión**, salvo que el usuario marque explícitamente **`Guardar credenciales`**. Al actualizar el instalador, Inno Setup cierra automáticamente cualquier instancia previa de `ThalixVision.exe`.

### 2. Aplicación Android TV (`Thalix_Vision_TV.apk`)
- **Tecnologías**: Android (Kotlin + Gradle 8.7), WebView fullscreen con soporte de control remoto (D-Pad), descubrimiento automático del servidor en red LAN y vistas optimizadas (`server/static/tv_gate.html`, `tv.html`, `tv.js`).
- **Archivos principales**:
  - `android_tv/app/src/main/java/com/thalix/vision/tv/MainActivity.kt`: Shell nativo Android TV, descubrimiento LAN, gestión de preferencias (`remember_tv` desactivado por defecto para iniciar desde cero) y puente JS `ThalixAndroidTV`.
  - `server/static/tv_gate.html`: Pantalla de vinculación por clave de un solo uso o multi-TV con checkbox opcional **`Guardar credenciales en esta TV`**.
  - `server/static/tv.html` y `server/static/tv.js`: Escenario de pantalla completa (`100dvh`) con barra superior compacta (logo **Thalix Vision** + reloj en vivo), cuadrícula adaptable, menú lateral de ajustes con control remoto, retorno automático a cuadrícula a los 15 s (o pantalla fija prioritaria) y barra inferior PnL por equipo.

### 3. Aplicación Android Celular (`Thalix_Vision_Movil.apk`)
- **Tecnologías**: Android (Kotlin + Gradle 8.7), `MediaProjection` en servicio de primer plano (`ScreenShareService.kt`) con transmisión en segundo plano y adaptación automática vertical/horizontal, pantalla de entrada nativa offline (`assets/mobile_entry.html`) y UI móvil responsiva (`server/static/mobile.html`, `mobile.js`).
- **Archivos principales**:
  - `android_mobile/app/src/main/java/com/thalix/vision/mobile/MainActivity.kt`: Inicio limpio en `mobile_entry.html` (Paso 1: usuario/contraseña + `Guardar credenciales`; Paso 2: IP/puerto o escaneo LAN), autenticación nativa única contra `POST /api/login` con inyección directa de cookie `thalix_session` en `CookieManager` (sin doble login) y puente `ThalixAndroidMobile`.
  - `android_mobile/app/src/main/java/com/thalix/vision/mobile/ScreenShareService.kt`: Captura continua de pantalla Android en primer/segundo plano y envío por WebSocket `/ws/agent`.
  - `server/static/mobile.html` y `server/static/mobile.js`: Interfaz monocroma negro/blanco con navegación inferior limpia:
    - **Cliente**: `Inicio` (compartir pantalla + PnL en vivo), `Servidor` (editar/buscar IP y puerto) y `Perfil` (nombre visible, **`Mis APIs (PnL)`**, guardar credenciales y salir).
    - **Admin**: `Inicio` (buscador, mi pantalla, cuadrícula 2 columnas de pantallas en vivo con hoja de detalle para `Fijar en TV` / `Solo 15 s` + PnL), `Equipos` (filtros `Todos / Pendientes / Aceptados / Usuarios`), `TV` (generar claves y revocar TVs) y `Perfil` (servidor, **`Mis APIs (PnL)`**, guardar credenciales, `Empezar desde cero` y salir).

---

## Sistema de APIs PnL por usuario

- Cada usuario que proyecta su pantalla puede agregar sus propias APIs (hasta 8 empresas por cuenta: nombre, URL y token opcional):
  - **PC Cliente**: `Ajustes > Mis APIs`
  - **PC Admin**: `Ajustes > Mi pantalla > Mis APIs (PnL)`
  - **Celular (Cliente y Admin)**: `Perfil > Mis APIs (PnL)`
- Endpoints dedicados: `GET /api/my-device/pnl-apis` y `POST /api/my-device/pnl-apis` (con proxy local `/api/local/my-pnl-apis` en PC).
- **Aislamiento y privacidad**: Un cliente solo puede leer o modificar las APIs de su propio dispositivo/usuario (`403 Forbidden` sobre cualquier otro equipo). En pantalla, Admin y TV solo se muestra la **gráfica de progresión y el porcentaje `%`**, nunca montos de dinero.

---

## Seguridad implementada

- Contraseñas almacenadas con hash **PBKDF2** (`server/auth.py`).
- Sesiones mediante cookies `HttpOnly` (`thalix_session`) y revocación inmediata al cerrar sesión.
- Bloqueo estricto de roles (`403` para clientes sobre endpoints de Admin o control de TV).
- Claves de TV de un solo uso (con opción multi-TV revocable) y canal `/ws/tv` estrictamente de solo lectura.
- Tokens únicos por dispositivo (`device_token`) para impedir suplantación de equipos en `/ws/agent`.
- API local del lanzador PC restringida a `127.0.0.1:8099` con validación de `Host` y `Origin`.

---

## Estructura del repositorio

```text
pantalla-control/
├── agent/                  # Agente de captura de pantalla Windows
├── app_launcher/           # Lanzador local PC (thalix_app.py + ui.html)
├── server/                 # Servidor central FastAPI, auth y vistas web/TV/móvil
│   └── static/             # master, tv, tv_gate, mobile, login, styles y logos
├── android_tv/             # Proyecto Android Studio / Gradle para Android TV
├── android_mobile/         # Proyecto Android Studio / Gradle para Celular Android
├── build/                  # Spec de PyInstaller e instalador Inno Setup (.iss)
└── dist/                   # Entregables compilados (.exe y .apk)
```

---

## Cómo compilar desde el código fuente

### Instalador Windows PC (`.exe`)
```powershell
pyinstaller --noconfirm --clean build\ThalixVision.spec
ISCC.exe build\ThalixVisionInstaller.iss
# Salida: dist\Instalar_Thalix_Vision.exe
```

### Android TV y Android Celular (`.apk`)
```powershell
# Android TV
cd android_tv
gradle assembleDebug --no-daemon
# Salida: android_tv\app\build\outputs\apk\debug\app-debug.apk -> dist\Thalix_Vision_TV.apk

# Android Celular
cd ..\android_mobile
gradle assembleDebug --no-daemon
# Salida: android_mobile\app\build\outputs\apk\debug\app-debug.apk -> dist\Thalix_Vision_Movil.apk
```
