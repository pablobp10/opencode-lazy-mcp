> 🌐 Languages: [English](README.md) | Español

![opencode-lazy-mcp](docs/banner.es.svg)

<div align="center">
  <a href="https://star-history.com/#pablobp10/opencode-lazy-mcp&Date">
    <img src="https://api.star-history.com/svg?repos=pablobp10/opencode-lazy-mcp&type=Date" alt="Gráfico de estrellas" width="50%">
  </a>
</div>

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
| 2 | Enciende cada nevera, comprueba que funciona y la cierra. | Health check con `initialize` + `tools/list` por stdio (**local**) o HTTP (**remote**, Streamable HTTP o SSE legacy, con token OAuth del store de OpenCode si existe). Solo los que responden se marcan como sanos. |
| 3 | Deja encendidas las neveras que fallaron y apaga solo las que funcionan. | Los servidores sin health check correcto **no se añaden a `disabled`**: siguen bajo gestión normal de OpenCode. |
| 4 | Pone los botones en el mismo sitio de siempre. | `ctx.tool.transform` registra las herramientas de los servidores sanos con `options.namespace = <servidor>`, es decir `tools.<servidor>.<herramienta>`. |
| 5 | Al pulsar un botón, comprueba permisos y ejecuta. | `ctx.permission.assert` con la acción `<servidor>_<herramienta>`; luego `tools/call` directo. Si el cliente murió, se descarta y se reintenta una vez. |
| 6 | Si el servidor avisa de cambios, actualiza los esquemas. | `notifications/tools/list_changed` dispara `tools/list` + `ctx.tool.reload()`, sin reiniciar OpenCode. |
| 7 | Si el servidor pide confirmar algo, aparece un formulario. | `elicitation/create` (modo formulario) por stdio, Streamable HTTP, SSE legacy o el broker se traduce a `ctx.session.form` y la respuesta vuelve al servidor. Sin API de formularios o con esquemas no soportados responde `cancel`. |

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
| `healthConcurrency` | Cuántos MCPs se comprueban a la vez al arrancar cuando se usa la ruta con caché. | Pool de workers con límite (1–32) sobre la cola de servidores; `Promise.all` de los workers. | `16` |
| `coldStartBatchSize` | Cuántos MCPs conecta OpenCode a la vez en un arranque en frío. | Todos empiezan desactivados; cada lote se activa con `mcp.transform` + `reload`, se comprueba y los sanos se desactivan antes del siguiente lote. Los fallidos siguen conectados. | `2` |
| `coldStartBatchTimeoutMs` | Tiempo máximo de espera a que un lote deje de estar `pending`. | Sondea `mcp.list()` cada 100 ms; si no hay estados, comprueba directamente. | `30000` |
| `verify` | Verificar siempre o fiarse de una comprobación reciente. | `"always"` prueba cada MCP en cada arranque; `"cached"` reutiliza `health` si no ha caducado. | `"cached"` |
| `healthTtlMs` | Cuánto dura la caché de salud con `verify: "cached"`. | Compara timestamp y hash de la configuración; si cambia, vuelve a verificar. | `86400000` (24 h) |
| `enforcePermissions` | Respetar las reglas `deny` de OpenCode para MCPs. | `ctx.permission.assert` antes de ejecutar cada herramienta proxy. | `true` |
| `sharedBroker` | Reutilizar un solo proceso MCP entre ubicaciones/sesiones. | Cliente broker sobre socket Unix; el daemon gestiona procesos e idle timeout. | `true` |
| `maxConcurrentCalls` | Cuántas llamadas simultáneas por MCP. | Semáforo con cola FIFO; evita saturar servidores lentos. Los clientes stdio y SSE legacy serializan las llamadas por conexión (una a la vez). | `4` |
| `maxQueuedCalls` | Cuántas llamadas pueden esperar en cola por MCP. | Si se llena, la llamada falla rápido con `MCP ocupado`. | `16` |
| `lazyFromCache` | Ruta rápida opcional: fiarse de una caché de salud fresca para que los MCP cacheados nunca arranquen. | Omite el probe mientras la caché de salud esté fresca y haya esquemas guardados. Desactivada por defecto para que todo arranque pase por el arranque por lotes. | `false` |
| `readMcpServers` | Gestionar también los MCP declarados en `mcpServers` (estilo Claude Desktop) desde el archivo de configuración. | Lee `opencode.json`/`.jsonc` del proyecto y global, los normaliza y expone sus herramientas en modo lazy aunque OpenCode no los registre. | `true` |
| `toolInclude` / `toolExclude` | Filtros glob de nombres de herramientas, globales. | `include` gana sobre `exclude`; admite `*` y `?`. | ninguno |
| `serverTools` | Filtros de herramientas por servidor. | `{ servidor: { include?, exclude? } }`; sobrescribe los globales. | ninguno |
| `maxLifetimeMs` | Reciclar un MCP tras este tiempo de vida, aunque esté activo. | Temporizador que cierra el cliente; se reinicia en la siguiente llamada. | `0` (off) |
| `callTimeoutMs` | Timeout por llamada de herramienta. | Envoltorio `Promise.race` sobre `callTool`. | `0` (off) |
| `maxRetries` | Reintentos tras una llamada fallida. | Reconstruye el cliente entre intentos y aparca si procede. | `1` |
| `retryBackoffMs` | Backoff base entre reintentos. | Exponencial: `base * 2^(intentos-1)`. | `200` |
| `parkAfterFailures` | Fallos consecutivos antes de aparcar un servidor. | Los servidores aparcados rechazan llamadas hasta `parkedRetryMs`. | `3` |
| `parkedRetryMs` | Espera antes de reintentar un servidor aparcado. | Puerta por timestamp en `clientFor()`. | `300000` (5 min) |
| `sanitizeResults` | Eliminar caracteres Unicode invisibles de los resultados. | Quita `U+E0000–U+E007F` (contrabando de prompt injection). | `true` |
| `statusCommand` | Registrar el comando de estado. | Se quitó de la doc; solo se activa si lo pides. | `false` |
| `statusCommandName` | Nombre del comando de estado. | Renombra `/lazy-mcp-status`. | `lazy-mcp-status` |
| `permissionResource` | Recurso pasado a `permission.assert`. | Por defecto `*` para que las reglas usen la action normalizada. | `*` |
| `permissionSave` | Patrones guardados al pulsar “Allow always”. | Se persisten con `permission.assert`. | `["*"]` |
| `permissionMetadata` | Incluir detalle de servidor/herramienta en el prompt. | Va en `metadata` (no se compara en reglas). | `true` |
| `normalizePermissionNames` | Normalizar nombres a `[A-Za-z0-9_-]` en permisos. | Puntos y otros caracteres pasan a `_`, como OpenCode. | `true` |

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
| Compatibilidad de servidores | Formatos `stdio`/`http`/`sse`, remotos OAuth y SSE legacy. | `server-compat.test.mjs` → `TODO OK` |
| Refresh OAuth | Renueva un token caducado y persiste la credencial rotada. | `oauth-refresh.test.mjs` → `OAUTH REFRESH OK` |
| Elicitación | Las confirmaciones del servidor se convierten en formularios de sesión y devuelven la respuesta. | `elicitation.test.mjs` → `ELICITATION OK` |
| Carga en OpenCode | Que el host lo reconozca como plugin. | `opencode plugin list` → `opencode-lazy-mcp  0.1.7  opencode-lazy-mcp` |

El test usa un `ctx` simulado (`mcp`, `tool`, `storage`) y un servidor MCP stdio real, así que no depende de que haya red ni de modelos cargados.

---

## ⚠️ Limitaciones (honestidad antes que magia)

| 👀 En cristiano | 🔧 Técnicamente |
|---|---|
| El refresh OAuth necesita refresh token y endpoint de token. | Se gestionan `local` (stdio) y `remote` (Streamable HTTP y SSE legacy). Para remotos con OAuth el plugin lee el store de OpenCode, renueva el access token caducado con `grant_type=refresh_token` y escribe la credencial rotada de vuelta. No hace el flujo interactivo: si el refresh token está revocado o el servidor exige client secret/DPoP, hay que reautorizar en OpenCode. El doctor normaliza configs estilo Claude Desktop y, con `readMcpServers`, el plugin también las expone en vivo. |
| El arranque tarda unos segundos y con muchos MCP va a propósito por tandas. | En frío se cargan `coldStartBatchSize` MCPs a la vez (2 por defecto), se comprueba cada tanda y se desactivan los sanos antes de seguir. La ruta rápida con caché es opcional con `lazyFromCache: true`. |
| La elicitación en formulario necesita la API de formularios de sesión de OpenCode. | Requiere un host OpenCode que exponga `ctx.session.form` (verificado con OpenCode v2.5.1); versiones anteriores responden `cancel`. La elicitación en modo URL no está soportada y responde `cancel`. |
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
│   ├── elicitation.ts    # tipos de elicitación MCP, capability y mapeo a formulario
│   ├── mcp-client.ts     # cliente MCP stdio + tipos comunes (grupo de procesos)
│   ├── http-client.ts    # cliente MCP Streamable HTTP (JSON / SSE)
│   ├── broker.ts         # daemon compartido que gestiona procesos MCP
│   └── broker-client.ts  # cliente del broker sobre socket Unix
├── test/
│   ├── plugin.test.mjs   # plugin completo con ctx simulado
│   ├── http-client.test.mjs # servidor HTTP falso (sesión + event-stream)
│   ├── broker.test.mjs   # broker compartido contra un MCP real
│   ├── elicitation.test.mjs # elicitación en stdio/HTTP/SSE/broker y formulario
│   ├── mock-mcp.cjs      # servidor stdio de prueba
│   ├── mock-elicit.cjs   # servidor stdio que pide elicitación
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

El soporte es opcional y simple:

- Cualquier donación se agradece en el proyecto.
- Cualquier suscripción da prioridad en issues (best-effort).

### Enlaces de soporte

- [GitHub Sponsors](https://github.com/sponsors/pablobp10)
- [Ko-fi](https://ko-fi.com/pablobp10)

El reconocimiento de sponsors y la prioridad en issues se automatizan con GitHub Actions.

<!-- sponsors -->
<!-- sponsors -->

---

## 🔐 Permisos

Las herramientas proxy verifican acciones `<servidor>_<herramienta>`, así que puedes controlarlas con reglas de OpenCode V2:

```jsonc
{
  "permissions": [
    { "action": "github_*", "resource": "*", "effect": "deny" },
    { "action": "github_get_issue", "resource": "*", "effect": "allow" }
  ]
}
```

Las acciones se normalizan a letras, dígitos, `_` y `-`. Usa `enforcePermissions: false` solo si quieres renunciar al control por herramienta.

El esquema completo de opciones está en [`docs/plugin-options.schema.json`](docs/plugin-options.schema.json).

---

## 🩺 Doctor

```sh
npx opencode-lazy-mcp doctor --config ./opencode.json --json
```

Comprueba la configuración, descubre MCPs, lista herramientas expuestas y muestra acciones de permisos listas para copiar. Devuelve código `1` si hay errores.

---

## 🤝 Contribuir

Las contribuciones son bienvenidas. Ver [CONTRIBUTING.md](CONTRIBUTING.md) y [CHANGELOG.md](CHANGELOG.md).

---

## 📄 Licencia

MIT — puedes usarlo, modificarlo y publicarlo; solo mantén el aviso de copyright.

<div align="center">

**opencode-lazy-mcp** — Hecho con IA y ❤️

[![Stars](https://img.shields.io/github/stars/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/stargazers)
[![Forks](https://img.shields.io/github/forks/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/network/members)
[![Issues](https://img.shields.io/github/issues/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/issues)

</div>
