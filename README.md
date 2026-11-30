# opencode-lazy-mcp

Plugin de OpenCode V2 que mantiene los servidores MCP **desconectados** hasta que se solicita una de sus herramientas. Objetivo: no pagar RAM de 34 procesos MCP cuando no se usan, sin cambiar de perfil ni de agente.

## Estado

**MVP / trabajo en curso.** Repo local, aún no publicado en GitHub ni en npm. Nombre provisional.

## Cómo funciona

1. Al cargar, lista los MCP configurados y los deja con `disabled: true` mediante `ctx.mcp.transform` + `ctx.mcp.reload()`.
2. Registra herramientas proxy en el namespace `lazy_<servidor>` con los esquemas de las herramientas reales (guardados en `ctx.storage`).
3. Cuando el modelo llama a una herramienta proxy, el plugin conecta ese servidor, programa su desconexión tras `idleTimeoutMs` y devuelve los argumentos.
4. El modelo repite la llamada con la herramienta real (`tools.<servidor>.<herramienta>`), que ya está disponible.

## Limitación conocida

La primera llamada **no reenvía el resultado real**: conecta y pide el reintento. Es una decisión del MVP porque la API de plugins expone `ctx.tool.hook("execute.before"/"execute.after")` y `ctx.mcp`, pero no una llamada directa documentada a una herramienta ya registrada. El siguiente paso es eliminar ese doble paso.

Además, la **primera vez** hay que conectar brevemente los servidores para catalogar sus herramientas; ese arranque inicial sí consume RAM una sola vez. El catálogo se guarda en `storage` y se reutiliza.

## Instalación (cuando se publique)

```jsonc
{
  "plugins": [
    {
      "package": "opencode-lazy-mcp",
      "options": {
        "servers": ["chrome-devtools", "playwright", "github"],
        "idleTimeoutMs": 300000,
        "catalogWaitMs": 2500
      }
    }
  ]
}
```

Si `servers` se omite, se gestionan todos los MCP configurados.

## Desarrollo local

```sh
# en el proyecto donde quieras probarlo
# opencode.json -> "plugins": ["./plugins/opencode-lazy-mcp"]
```

Requisitos: OpenCode V2 y `@opencode/plugin`.

## Publicación prevista

- GitHub: repo `opencode-lazy-mcp` (nombre definitivo por decidir).
- npm: `npm publish` con `src/index.ts` como export `.`.
- Instalación por `opencode plugin add opencode-lazy-mcp` o `github:usuario/opencode-lazy-mcp`.
