![opencode-lazy-mcp](docs/banner.svg)

<p align="center">
  <img src="https://img.shields.io/npm/v/opencode-lazy-mcp?color=3F51B5&style=flat-square&label=npm" alt="npm">
  <img src="https://img.shields.io/badge/engine-OpenCode%20V2-00BCD4?style=flat-square" alt="OpenCode V2">
  <img src="https://img.shields.io/badge/build-tests%20pass-4CAF50?style=flat-square" alt="tests">
  <img src="https://img.shields.io/badge/license-MIT-FF4081?style=flat-square" alt="MIT">
  <img src="https://img.shields.io/badge/where-Termux%20%2F%20Android-3F51B5?style=flat-square" alt="platform">
</p>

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
| 2 | Enciende cada nevera, comprueba que funciona y la cierra. | **Health check**: por cada servidor local, `initialize` + `tools/list` por stdio. Solo los que responden se marcan como sanos; esquemas y configuración se guardan en `ctx.storage` con clave `catalog`. |
| 3 | Deja encendidas las neveras que fallaron y apaga solo las que funcionan. | Los servidores sin health check correcto **no se añaden a `disabled`**: siguen bajo gestión normal de OpenCode, así que no se pierde funcionalidad. |
| 4 | Pone los botones en el mismo sitio de siempre. | `ctx.tool.transform` registra las herramientas de los servidores sanos con `options.namespace = <servidor>`, es decir `tools.<servidor>.<herramienta>`. |
| 5 | Al pulsar un botón, enciende ese MCP y le pasa la orden. | `spawn(command)`, handshake MCP, `tools/call` y conversión del result a `{ content }`. El proceso se reutiliza y se cierra tras `idleTimeoutMs`. |

> **Nota de diseño:** el health check se hace en cada arranque, así que un servidor que antes fallaba puede recuperarse y viceversa. El catálogo resultante se guarda en `storage` (no en la config), para no ensuciar tu `opencode.json`. Los fallos se registran en el log como `[lazy-mcp] health check falló para <nombre>`.

---

## 🧩 Instalación

### 1. Paquete npm

```sh
npm install -g opencode-lazy-mcp
```

### 2. Con LabSys (igual que el resto de tus plugins)

LabSys hace lo mismo —`npm install -g`— y además lo anota en tu `requirements.txt` como Infrastructure-as-Code:

```sh
labsys npm opencode-lazy-mcp
```

> **En cristiano:** `labsys` es tu gestor de paquetes del laboratorio: instala y deja constancia escrita. **Técnicamente:** la función `labsys` de `~/.bashrc` llama a `npm install -g "$@"` con `OS_TAG="npm"` y registra el paquete en el manifiesto unificado.

### 3. Activar en OpenCode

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

---

## ✅ Pruebas

| Prueba | 👀 En cristiano | 🔧 Comando / resultado |
|---|---|---|
| Sintaxis | Que el código no tenga errores de escritura. | `node --experimental-strip-types --check src/*.ts` → OK |
| Cliente MCP | Que sepa hablar con un servidor de verdad. | `initialize` + `tools/list` + `tools/call` contra un mock stdio → `ECO:hola` |
| Plugin completo | Que apague, registre y devuelva el resultado real. | `npm test` → 5 aserciones OK |
| Carga en OpenCode | Que el host lo reconozca como plugin. | `opencode plugin list` (dentro del proyecto) → `opencode-lazy-mcp  local  …` |

El test usa un `ctx` simulado (`mcp`, `tool`, `storage`) y un servidor MCP stdio real, así que no depende de que haya red ni de modelos cargados.

---

## ⚠️ Limitaciones (honestidad antes que magia)

| 👀 En cristiano | 🔧 Técnicamente |
|---|---|
| Solo funciona con MCPs que se ejecutan como comando local. | Los servidores `type: remote` (Streamable HTTP) se dejan intactos: necesitarían un cliente HTTP distinto. |
| El arranque tarda unos segundos. | El health check arranca cada servidor una vez para verificarlo y leer `tools/list`, en paralelo (16 por defecto, configurable con `healthConcurrency`). Es el precio de comprobar que todos funcionan antes de apagarlos. |
| Un servidor muy antiguo podría no entenderse. | El handshake negocia `protocolVersion: 2025-11-25`. |
| En Android el watcher de directorios no está soportado. | OpenCode vigila los archivos `src/*.ts` con backend `node`; el directorio da `watcher backend not supported`, pero la carga del plugin funciona (verificado en el log). |

---

## 📁 Estructura

```text
opencode-lazy-mcp/
├── docs/banner.svg       # cabecera visual (estilo Material)
├── src/
│   ├── index.ts          # plugin: config MCP, catálogo, registro de herramientas
│   └── mcp-client.ts     # cliente MCP mínimo por stdio, sin dependencias
├── test/
│   ├── plugin.test.mjs   # test determinista con ctx simulado
│   └── mock-mcp.cjs      # servidor MCP de prueba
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

## 📄 Licencia

MIT — puedes usarlo, modificarlo y publicarlo; solo mantén el aviso de copyright.
