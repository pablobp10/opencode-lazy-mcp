> 🌐 Languages: [English](README.md) | Español

![opencode-lazy-mcp](docs/banner.svg)

<p align="center">
  <img src="https://img.shields.io/npm/v/opencode-lazy-mcp?color=3F51B5&style=flat-square&label=npm" alt="npm">
  <img src="https://img.shields.io/badge/engine-OpenCode%20V2-00BCD4?style=flat-square" alt="OpenCode V2">
  <img src="https://img.shields.io/badge/build-tests%20pass-4CAF50?style=flat-square" alt="tests">
  <img src="https://img.shields.io/badge/license-MIT-FF4081?style=flat-square" alt="MIT">
  <img src="https://img.shields.io/badge/built%20with-AI-8E44AD?style=flat-square" alt="Built with AI">
  <img src="https://img.shields.io/badge/where-Termux%20%2F%20Android-3F51B5?style=flat-square" alt="platform">
</p>

<div align="center">
  <img src="https://user-images.githubusercontent.com/73097560/115834477-dbab4500-a447-11eb-908a-139a6b914685.gif" width="100%">
</div>

> **En una frase:** tus servidores MCP dejan de ocupar RAM mientras no los usas, y el agente sigue llamando a `tools.<servidor>.<herramienta>` como si nada hubiera cambiado.

---

## 💡 ¿Qué problema resuelve?

| 👀 En cristiano | 🔧 Técnicamente |
|---|---|
| Tienes 34 MCPs configurados. Aunque no los uses, están ahí, comiendo memoria como 34 neveras encendidas. En un móvil eso se nota: menos RAM para el modelo local. | Cada MCP `type: local` es un **proceso hijo persistente** que OpenCode arranca en el `setup` y mantiene vivo por stdio durante toda la sesión. 34 entradas → 18–32 procesos reales (dispatcher → `npx` → servidor → bridge Python), con 0,6–4,4 GiB de RSS. |
| Con este plugin, las neveras están apagadas. Cuando pides algo de una, se enciende sola, se usa y se apaga al rato. | El plugin pone `disabled: true` en la config de cada MCP vía `ctx.mcp.transform`, y registra las herramientas él mismo bajo el **mismo namespace**, ejecutándolas con un cliente MCP propio por stdio. |

**Resultado:** no cambias de perfil, no cambias de agente, no cambias de herramientas. Solo hay menos procesos vivos.

---

## 🧠 Cómo funciona

```text
   OpenCode              Plugin                     Servidor MCP real
   (agente)          (lazy-mcp)                    (proceso hijo)
      │                   │                               │
      │ tools.github.*    │                               │  ⏰ dormido
      ├──────────────────►│                               │
      │                   │  spawn + initialize           │
      │                   ├──────────────────────────────►│  ⚡ despierta
      │                   │  tools/call (JSON-RPC)        │
      │                   │◄──────────────────────────────┤
      │  resultado real   │                               │
      │◄──────────────────┤  idleTimeoutMs → SIGTERM      │  💤 se duerme
```

| Paso | 👀 En cristiano | 🔧 Técnicamente |
|---|---|---|
| 1 | Espera a que OpenCode haya registrado los MCP. | El plugin se carga antes de que existan; sondea `editor.list()` dentro de `ctx.mcp.transform` hasta que aparecen las configuraciones (máx. 60 s). |
| 2 | Enciende cada nevera, comprueba que funciona y la cierra. | **Health check** en paralelo (16 por defecto): `initialize` + `tools/list` por stdio (**local**) o Streamable HTTP (**remote** sin OAuth). Solo los que responden se marcan como sanos. |
| 3 | Deja encendidas las neveras que fallaron y apaga solo las que funcionan. | Los servidores sin health check correcto **no se añaden a `disabled`**: siguen bajo gestión normal de OpenCode. |
| 4 | Pone los botones en el mismo sitio de siempre. | `ctx.tool.transform` registra las herramientas de los servidores sanos con `options.namespace = <servidor>`, es decir `tools.<servidor>.<herramienta>`. |
| 5 | Al pulsar un botón, comprueba permisos y ejecuta. | `ctx.permission.assert` con la acción `<servidor>_<herramienta>`; luego `tools/call` directo. Si el cliente murió, se descarta y se reintenta una vez. |
| 6 | Si el servidor avisa de cambios, actualiza los esquemas. | `notifications/tools/list_changed` dispara `tools/list` + `ctx.tool.reload()`, sin reiniciar OpenCode. |

> **Nota de diseño:** el health check se hace en cada arranque, así que un servidor que antes fallaba puede recuperarse y viceversa. El catálogo resultante se guarda en `storage` (no en la config), para no ensuciar tu `opencode.json`. Los fallos se registran en el log como `[lazy-mcp] health check falló para <nombre>`.

---

## 🧩 Instalación

### 1. Paquete npm

```sh
npm install -g opencode-lazy-mcp
```

### 2. Activar en OpenCode

Añade el plugin a la **config del proyecto donde trabajes**:

```jsonc
{
  "plugins": ["opencode-lazy-mcp"]
}
```

O, si estás desarrollando desde el repo:

```jsonc
{
  "plugins": ["/ruta/a/opencode-lazy-mcp"]
}
```

> **Importante:** la configuración de plugins es **por proyecto**. Si trabajas en otro directorio, el plugin no se carga allí. Si lo quieres en todos lados, añade la entrada a `~/.config/opencode/opencode.json`.

También puedes usar el CLI: `opencode plugin add opencode-lazy-mcp`.

---

## ⚙️ Configuración

```jsonc
{
  "plugins": [
    {
      "package": "opencode-lazy-mcp",
      "options": {
        "servers": ["github", "rea", "chrome-devtools"],
        "idleTimeoutMs": 300000
      }
    }
  ]
}
```

| Opción | 👀 En cristiano | 🔧 Técnicamente | Defecto |
|---|---|---|---|
| `servers` | Qué neveras quieres que gestione. Si no lo dices, todas las que sean locales. | Filtra los nombres devueltos por `ctx.mcp.list()`; solo acepta `type: local` con `command` array. | todos los MCP locales |
| `idleTimeoutMs` | Cuánto tarda en apagarse un MCP después de usarlo. | Temporizador `unref()` por servidor; al vencer, `client.close()` (SIGTERM). | `300000` (5 min) |
| `healthConcurrency` | Cuántos MCPs se comprueban a la vez al arrancar. | Pool de workers con límite (1–32) sobre la cola de servidores; `Promise.all` de los workers. | `16` |
| `verify` | Verificar siempre o fiarse de una comprobación reciente. | `"always"` prueba cada MCP en cada arranque; `"cached"` reutiliza `health` si no ha caducado. | `"cached"` |
| `healthTtlMs` | Cuánto dura la caché de salud con `verify: "cached"`. | Compara timestamp y hash de la configuración; si cambia, vuelve a verificar. | `86400000` (24 h) |
| `enforcePermissions` | Respetar las reglas `deny` de OpenCode para MCPs. | `ctx.permission.assert` antes de ejecutar cada herramienta proxy. | `true` |
| `sharedBroker` | Reutilizar un solo proceso MCP entre ubicaciones/sesiones. | Cliente broker sobre socket Unix; el daemon gestiona procesos e idle timeout. | `true` |
| `maxConcurrentCalls` | Cuántas llamadas simultáneas por MCP. | Semáforo con cola FIFO; evita saturar servidores lentos. | `4` |
| `maxQueuedCalls` | Cuántas llamadas pueden esperar en cola por MCP. | Si se llena, la llamada falla rápido con `MCP ocupado`. | `16` |

---

## ✅ Pruebas

| Prueba | 👀 En cristiano | 🔧 Comando / resultado |
|---|---|---|
| Sintaxis | Que el código no tenga errores de escritura. | `node --experimental-strip-types --check src/*.ts` → OK |
| Cliente stdio | Que sepa hablar por JSON-RPC y detectar cambios. | `initialize`/`tools/list`/`tools/call` + `notifications/tools/list_changed` → OK |
| Cliente HTTP | Que funcione con MCP remotos. | Servidor HTTP falso con `mcp-session-id` y SSE → `HTTP:hola` |
| Robustez | Que un proceso muerto no cuelgue 60 s. | `exit` marca `failure` y la llamada falla al instante → OK |
| Plugin completo | Permisos, comando de estado, sano/fallido y resultado real. | `npm test` → 28 aserciones OK |
| Broker compartido | Un daemon gestiona MCPs entre ubicaciones. | `broker.test.mjs` → `BROKER OK` |
| Carga en OpenCode | Que el host lo reconozca como plugin. | `opencode plugin list` → `opencode-lazy-mcp  0.1.7  opencode-lazy-mcp` |

El test usa un `ctx` simulado (`mcp`, `tool`, `storage`) y un servidor MCP stdio real, así que no depende de que haya red ni de modelos cargados.

---

## ⚠️ Limitaciones (honestidad antes que magia)

| 👀 En cristiano | 🔧 Técnicamente |
|---|---|
| Los MCP remotos con OAuth quedan fuera. | Se gestionan `local` (stdio) y `remote` (Streamable HTTP sin OAuth, como `gh_grep`). Un remoto con OAuth se deja bajo gestión de OpenCode porque el plugin no hace el flujo de autorización. |
| El arranque tarda unos segundos la primera vez. | Health check paralelo (16 por defecto). Con `verify: "cached"` (default) se reutiliza la caché mientras no caduque. |
| Un servidor con `npx` deja procesos huérfanos. | El cliente stdio lanza el proceso en su propio grupo y mata el grupo entero (`SIGTERM`, luego `SIGKILL`). |
| Un servidor muy antiguo podría no entenderse. | El handshake negocia `protocolVersion: 2025-11-25`. |
| En Android el watcher de directorios no está soportado. | OpenCode vigila los archivos `src/*.ts` con backend `node`; el directorio da `watcher backend not supported`, pero la carga del plugin funciona (verificado en el log). |

---

## 📁 Estructura

```text
opencode-lazy-mcp/
├── docs/banner.svg       # cabecera visual (estilo Material)
├── src/
│   ├── index.ts          # plugin: config, health, permisos, comando, métricas
│   ├── mcp-client.ts     # cliente MCP stdio + tipos comunes (grupo de procesos)
│   ├── http-client.ts    # cliente MCP Streamable HTTP (JSON / SSE)
│   ├── broker.ts         # daemon compartido que gestiona procesos MCP
│   └── broker-client.ts  # cliente del broker sobre socket Unix
├── test/
│   ├── plugin.test.mjs   # plugin completo con ctx simulado
│   ├── http-client.test.mjs # servidor HTTP falso (sesión + event-stream)
│   ├── broker.test.mjs   # broker compartido contra un MCP real
│   ├── mock-mcp.cjs      # servidor stdio de prueba
│   └── mock-exit.cjs     # servidor que muere tras initialize
├── .github/workflows/ci.yml # build + tests en cada push/PR
├── package.json
├── tsconfig.json
└── README.md
```

---

## 🚀 Publicación

- **GitHub:** `github.com/pablobp10/opencode-lazy-mcp`
- **npm:** `opencode-lazy-mcp`

El paquete publica `src/` tal cual (TypeScript). OpenCode lo carga directamente desde el export `.`, igual que los plugins locales.

---

## 🤖 Hecho con IA

> [!NOTE]
> Este repositorio se ha desarrollado con asistencia de IA y revisión humana. El código, tests y documentación se validan con `npm test` antes de publicar.

---

## 💖 Support

If you find `opencode-lazy-mcp` useful, consider supporting its development. Every contribution, no matter the size, is greatly appreciated.

### Choose your preferred way to contribute:

| Platform | Best for | Link |
|---|---|---|
| **GitHub Sponsors** | Developers & companies on GitHub | [Sponsor](https://github.com/sponsors/pablobp10) |
| **Ko-fi** | Quick one-time or monthly donations | [Support](https://ko-fi.com/pablobp10) |

### Why support?

Your support helps maintain and improve `opencode-lazy-mcp`. It covers hosting, development time, and keeps the project free and open for everyone.

Thank you to all our sponsors and backers! 🙏

---

## 🤝 Contribuir

Las contribuciones son bienvenidas. Ver [CONTRIBUTING.md](CONTRIBUTING.md) y [CHANGELOG.md](CHANGELOG.md).

---

## ⭐ Historial de estrellas

<div align="center">
  <a href="https://star-history.com/#pablobp10/opencode-lazy-mcp&Date">
    <img src="https://api.star-history.com/svg?repos=pablobp10/opencode-lazy-mcp&type=Date" alt="Gráfico de estrellas" width="100%">
  </a>
</div>

---

## 📄 Licencia

MIT — puedes usarlo, modificarlo y publicarlo; solo mantén el aviso de copyright.

<div align="center">

**opencode-lazy-mcp** — Hecho con IA y ❤️

[![Stars](https://img.shields.io/github/stars/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/stargazers)
[![Forks](https://img.shields.io/github/forks/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/network/members)
[![Issues](https://img.shields.io/github/issues/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/issues)

</div>
