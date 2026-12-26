# Plan de optimización

**Proyecto:** WhatsApp Automation – CRM, bot y asistente inteligente
**Base:** `01-informe-investigacion.md` y `02-diagnostico.md`
**Objetivo:** mejorar seguridad, fiabilidad, rendimiento y mantenibilidad sin crear un proyecto nuevo, sin romper la arquitectura ni las funcionalidades existentes, y sin introducir costos ni servicios externos sin autorización previa.

---

## 1. Principios rectores

1. **Cambios incrementales y reversibles:** cada mejora debe poder desplegarse y revertirse por separado; sin reescrituras masivas.
2. **Compatibilidad primero:** se conservan rutas, respuestas de API, nombres de tablas/columnas, reglas heredadas («Ver una vez», embudo que solo avanza, catálogo `ACTIVO/PAUSADO` + `Editar/Eliminar`) y el diseño del panel.
3. **Cero costo no autorizado:** todo lo que implique plan de pago, suscripción, clave nueva o servicio externo se presenta en la sección 6 y espera aprobación.
4. **Evidencia antes de afirmar:** cada fase termina con `npm run check` (y `npm test` cuando haya `node_modules`), validación de endpoints en preview y revisión de logs/diff.
5. **Sin secretos en el repositorio ni en informes.**
6. **Fechas y ventanas de mantenimiento:** los cambios de credenciales y despliegues a producción se coordinan con el usuario.

---

## 2. Fase 0 — Aplicada en esta iteración (hardening seguro ya implementado)

| # | Acción | Hallazgo | Estado |
|---|---|---|---|
| 0.1 | Sanear `backend/src/database/diag-check.js` (leer `DATABASE_URL`/`DIRECT_URL`, sin rutas locales ni credenciales) + check de regresión | S-01 | Hecho |
| 0.2 | Redactar `?token=` y parámetros sensibles en logs (`logRedact.js`, serializador en `pino-http`, `redact` en logger) + checks | S-02 | Hecho |
| 0.3 | 404 sin query string (`req.path`) + check | S-03 | Hecho |
| 0.4 | `apiFetch`: no hacer logout ni ocultar el error real en el 401 de `/api/auth/login` + check estático | U-01 | Hecho |
| 0.5 | Worker: comprobar conexión de WhatsApp antes de consumir límites y concurrencia + pruebas actualizadas | R-01 | Hecho |
| 0.6 | Cola: reclamo atómico `PENDING → PROCESSING` (`markProcessing` condicional) + pruebas | R-02 | Hecho |
| 0.7 | Rate limit: devolver cupos reservados si un límite posterior rechaza (`decrement` + compensación) + pruebas | R-03 | Hecho |
| 0.8 | Lista del chat: hora local con `fmtTime` + check | U-02 | Hecho |
| 0.9 | README actualizado (204 checks, API, seguridad, docs) | M-01 | Hecho |
| 0.10 | Documentación de entregables en `docs/` | M-06 | Hecho |

**Resultado:** `npm run check` 204/204 en verde en esa iteración (hoy **256/256** tras las Fases 2–3); sin nuevas dependencias; sin tocar credenciales en esa iteración.

### 2.1 Estado de ejecución con autorización del usuario (2026-12-26)

Tras revisar los entregables, el usuario autorizó ejecutar **directamente en producción** los bloques seguros sin costo, con verificación posterior. Resultado:

| Fase | Ítem | Estado real |
|---|---|---|
| 1 | 1.1 Rotar contraseña PostgreSQL/Supabase | **Omitida por decisión expresa del usuario** (queda pendiente; la credencial antigua sigue en el historial git) |
| 1 | 1.2 Rotar `JWT_SECRET`, `CRON_SECRET`, `WEBHOOK_SECRET`, evolution/IA keys | **Pendiente**: no autorizada explícitamente |
| 1 | 1.3 Desactivar/eliminar admin secundaria id=10 | **Hecho en producción** (id=10 `active=false`; id=1 ADMIN activo) |
| 1 | 1.4 Definir `CORS_ORIGIN` en Vercel producción | **Hecho** (`https://whatsapp-automation-peach.vercel.app`) |
| 1 | 1.6 Restringir `optional_host_permissions` de la extensión | **Hecho en código** (`https://*/*` eliminado; requiere recargar la extensión en los equipos) |
| 1 | 1.10 Limpieza de duplicados/sobrantes | **Hecho** (`index.html.bak`, `backend/backend/…`, `arreglo-ia (2).zip`, `fix-nombres.sql` eliminados tras confirmar que estaban trackeados y sin referencias) |
| 1 | 1.5, 1.8, 1.9 (accesos/2FA, token en URL, revocación de sesiones) | **Pendientes** (requieren decisión o gestión de cuentas) |
| 2 | 2.1 TTL del candado y `requeueStale` | **Hecho** (`SEND_SAFETY_MS = 20 s`, `LOCK_MARGIN_SECONDS = 30`, `STALE_PROCESSING_MINUTES = 5`, `lockTtlSecondsFor(budget)`) |
| 2 | 2.2 Idempotencia/registro de intento de envío | **No realizado**: la BD ya tiene `idempotency_key` e índice único parcial usado por campañas; el worker no cambió su protocolo de envío |
| 2 | 2.3 Política de cupos ante fallo | **Decisión del usuario:** mantener la política conservadora actual (sin cambios) |
| 2 | 2.4 Caché de `checkConnection()` | **Hecho** (5 s; `opts.fresh` y `clearConnectionCache()`); además `EVOLUTION_API_URL` de Vercel tiene prioridad sobre la URL guardada en DB |
| 2 | 2.5 Verificar trigger e índices en producción | **Hecho por lectura**: `trg_queue_updated` existe; índices de cola verificados |
| 2 | 2.6 Runbook de recuperación del admin | **Hecho**: `backend/scripts/reset-admin.js` + `npm run reset:admin` (variables de entorno, sin secretos en argumentos) |
| 2 | 2.7 Pruebas de concurrencia/límites | **Hecho**: ampliadas en `backend/checks/worker.check.js` y `evolution.service.test.js` |
| 2 | 2.8 Reconectar WhatsApp y reanudar cola | **Pendiente de acción del usuario** (escanear QR en el panel) |
| 3 | 3.1 Contactos y audiencia contra la API | **Hecho** (`/api/customers` con `search/status/interestType/limit/offset`, `/api/customers/count`, paginador y búsqueda server-side) |
| 3 | 3.2 Audiencia SQL, encolado por lotes y progreso agregado | **Hecho** (`normalizeAudience`, `countAudience`, `resolveAudience` con exclusión de opt-out, `enqueueMany` con `UNNEST` + `ON CONFLICT DO NOTHING`, `progressFor`; `POST /api/campaigns/audience-count`; rollback si falla el encolado) |
| 3 | 3.3 Importación de productos por lotes | **Hecho** (`POST /api/products/import`, hasta 100 por lote, el panel envía lotes de 50, reporte por fila) |
| 3 | 3.4 Timeout en `apiFetch` y 429 JSON | **Hecho** (`AbortController` 20 s, mensajes de red/timeout, handler 429 JSON en `apiLimiter`) |
| 3 | 3.5 Índices y rendimiento | **Hecho parcial**: `database/performance-indexes.sql` aplicado en producción (5 índices: mensajes por conversación/id, cola por estado/id, cola por campaña/estado, clientes por `updated_at`/id, unicidad parcial de `idempotency_key`); sin `pg_trgm` ni KPIs materializados |
| 3 | 3.6 Pausar `fetchHealth` en pestaña oculta | **Hecho** (`document.hidden` + `visibilitychange`) |
| 3 | 3.7 Limpieza de duplicados y scripts SQL documentados | **Hecho** (ver 1.10; orden de scripts documentado en README y `database/schema.sql` sincronizado) |
| 3 | 3.8 Jest + CI | **Hecho**: `npm ci`, `npm run check` (256/256), `npm test` (11 suites, 92/92) y `.github/workflows/ci.yml` (Node 22); workflow `CI` en verde sobre el commit `d2cdec8` |
| 3 | 3.9 E2E con Playwright/jsdom y 3.10 CSP/headers | **Pendientes** (sin dependencias nuevas) |
| 4 | Propuestas con costo | **No contratadas**: requieren cuentas, método de pago y presupuesto concreto |

> Detalle de implementación, archivos y pruebas en `04-cambios-implementados.md`. Los cambios se desplegaron directamente a producción por decisión del usuario (sin preview previo), con verificación posterior.

---

## 3. Fase 1 — Seguridad operativa (requiere autorización)

| # | Acción | Hallazgo | Motivo / riesgo si no se hace | Costo / alternativa | Autorización |
|---|---|---|---|---|---|
| 1.1 | **Rotar la contraseña de PostgreSQL/Supabase** y actualizar `DATABASE_URL` en Vercel; redeploy y verificación de health/login | S-01 | La contraseña estuvo en git (commit `704ec51`); cualquiera con el historial o una copia puede conectarse a la BD | Gratis. Alternativa: si se rota, actualizar la cadena en Vercel; si hay otros servicios usando la misma credencial, actualizarlos también | **Sí** (cambio de credencial) |
| 1.2 | **Revisar y rotar** (si se considera necesario) `JWT_SECRET`, `CRON_SECRET`, `WEBHOOK_SECRET`, `EVOLUTION_API_KEY`, `GEMINI_API_KEY` | S-01/S-02 | No hay evidencia de fuga de estos valores en el repo, pero la higiene tras una exposición y el historial compartido lo recomiendan como precaución | Gratis. Impacto de rotar `JWT_SECRET`: cierra todas las sesiones activas (el usuario vuelve a iniciar sesión). Rotar `CRON_SECRET` exige actualizar `database/cron.sql`/job de Supabase; `WEBHOOK_SECRET` exige actualizar el webhook en Evolution; `EVOLUTION_API_KEY` exige actualizar Railway y Vercel; `GEMINI_API_KEY` se regenera en Google AI Studio | **Sí** (cambio de credenciales) |
| 1.3 | **Desactivar o eliminar la cuenta ADMIN secundaria de prueba (id=10)** | S-05 | Reduce superficie de ataque | Gratis; borrado lógico (`active=false`) mejor que físico | **Sí** (modifica datos) |
| 1.4 | **Definir `CORS_ORIGIN`** en Vercel con el dominio del panel (y el origen de la extensión si se usa) | S-04 | Evita que cualquier sitio llame a la API desde el navegador | Gratis; un cambio de variable de entorno + redeploy | **Sí** (configuración) |
| 1.5 | Revisar accesos: 2FA en GitHub/Vercel/Supabase/Railway, colaboradores del repo, tokens de larga duración innecesarios | S-01 | Higiene de cuentas tras exposición | Gratis | **Sí** (cuentas) |
| 1.6 | Restringir `optional_host_permissions` de la extensión a dominios concretos; recargar extensión en los equipos | S-07 | Menor privilegio | Gratis; requiere redesplegar/recargar la extensión manualmente | **Sí** (cambio de extensión) |
| 1.7 | Endurecer `notFoundHandler`/errores (ya aplicado 0.3); revisar que ningún otro endpoint devuelva tokens en respuestas | S-03 | Consistencia | Gratis | No requiere |
| 1.8 | Evaluar **quitar el token de la URL** de multimedia: descargar con `fetch` + `Authorization` y usar `Blob URL`, o enlaces firmados de corta duración (HMAC con secreto existente) | S-06 | Evita JWT en historial/referrer/URLs compartidas | Gratis (sin nuevos servicios). Alternativa A (`fetch` + Blob) no cambia backend; alternativa B (enlaces firmados) cambia `/api/messages/:id/media` | **Sí** (cambio funcional del panel/API) |
| 1.9 | Evaluar revocación de sesiones con la tabla `sessions` (lista negra de JWT por `jti`) | S-06 | Permite cerrar sesiones robadas antes de 8 h | Gratis; requiere migración SQL + cambio en auth/middleware | **Sí** (cambio funcional) |
| 1.10 | Eliminar `public/index.html.bak` (también evita servir una copia antigua del panel), `backend/backend/src/...` duplicados, `arreglo-ia (2).zip` y revisar `fix-nombres.sql` | M-02 | Evita confusión, ediciones en archivos equivocados y exposición de copias obsoletas | Gratis; recomendable hacerlo en un commit dedicado y verificar que nada los referencie | **Sí** (eliminación de archivos) |

**Ventana recomendada para 1.1–1.4:** una sesión de mantenimiento corta (15–30 min) con respaldo previo de la base. Orden sugerido: respaldar → rotar contraseña de BD → actualizar Vercel → redeploy → verificar health/login → desactivar admin secundaria → fijar `CORS_ORIGIN`. Si algo falla, Vercel permite volver al deployment anterior; la contraseña antigua deja de servir al rotarla.

---

## 4. Fase 2 — Fiabilidad de la cola y del worker (sin servicios nuevos)

| # | Acción | Hallazgo | Impacto | Esfuerzo | Requiere |
|---|---|---|---|---|---|
| 2.1 | Aumentar el margen del TTL del candado respecto al presupuesto real de ejecución y documentar/ajustar `requeueStale` para que sea mayor que el timeout máximo de una llamada a Evolution | R-04 | Menos riesgo de doble envío | Bajo | Código + checks; cambios en producción solo con la Fase 1/despliegue coordinado |
| 2.2 | Evaluar una clave de idempotencia/registro de intento de envío (p. ej. `send_attempt_id` o registrar el envío antes de llamar a Evolution con estado `PROCESSING` y `external_message_id` al confirmar) siempre que Evolution lo permita | R-04 | Trazabilidad y menos duplicados ante reintentos | Medio | Migración SQL y cambio de worker; autorización para tocar esquema en producción |
| 2.3 | Decidir política de cupos ante fallo de envío: (a) mantener consumo conservador actual, o (b) devolver cupo solo en errores definitivos de validación | R-05 | Rendimiento real vs. protección anti-ban | Bajo | Decisión de producto; prueba A/B controlada |
| 2.4 | Cachear `checkConnection()` 5–10 s o compartir el estado dentro de un mismo tick | R-07 | Menos latencia y llamadas a Evolution | Bajo | Código + checks |
| 2.5 | Verificar en producción que el trigger `trg_queue_updated` existe en `message_queue` y que los índices de cola están creados | R-08 | Garantiza la recuperación de atascados | Bajo | Consulta SQL de solo lectura (autorización para ejecutar en producción, aunque no modifica) |
| 2.6 | Runbook de recuperación del administrador (lectura de `ADMIN_EMAIL`/`ADMIN_PASSWORD` o script local administrativo que cree/resetee un ADMIN leyendo variables de entorno) | R-06 | Evita quedar sin acceso si se recrea la BD | Bajo | Código + documentación; si se ejecuta contra producción, autorización |
| 2.7 | Añadir pruebas de integración simuladas del worker con concurrencia (dos workers, claim conflictivo, candado expirado) y de límites con contadores persistentes | R-02/R-03/R-04 | Regresiones cubiertas sin base real | Medio | Código y checks |
| 2.8 | Operación: reconectar WhatsApp (QR/pairing) y reanudar cola cuando el usuario lo indique | R-09 | Restablece el servicio de salida | — | Acción del usuario/administrador en el panel |

---

## 5. Fase 3 — Rendimiento, escalabilidad y calidad (gratuito)

| # | Acción | Hallazgo | Impacto | Esfuerzo | Costo |
|---|---|---|---|---|---|
| 3.1 | Buscar contactos y seleccionar audiencia de campaña contra la API (`/api/customers?search=&limit=&offset=`) en lugar de filtrar solo los primeros 200 cargados | P-02 / U-03 | Funcionalidad completa con >200 clientes | Medio | Gratis |
| 3.2 | Resolver audiencia de campaña en SQL (filtros por estado/interés/consentimiento), encolar por lotes y calcular progreso de todas las campañas en una sola consulta agregada | P-01 | Escalabilidad y menos llamadas | Medio | Gratis |
| 3.3 | Importación de productos por lotes desde el panel (reutilizar/crear endpoint batch con reporte de errores por fila y barra de progreso) | P-03 / U-06 | Importaciones rápidas y con resultado claro | Medio | Gratis |
| 3.4 | Añadir timeout a `apiFetch` con `AbortController` y mensajes de error claros; personalizar 429 como JSON | U-04 / U-05 | Mejor UX ante redes lentas o límites | Bajo | Gratis |
| 3.5 | Revisar índices y rendimiento de: vista previa de chat (`listForChat`), KPIs del dashboard, búsqueda de productos (`ILIKE` → `pg_trgm` opcional) | P-04 / P-05 / P-06 | Sostenibilidad con volumen | Medio | Gratis (extensiones e índices en Supabase) |
| 3.6 | Pausar `fetchHealth` cuando la pestaña esté oculta | U-07 | Menos peticiones innecesarias | Muy bajo | Gratis |
| 3.7 | Limpieza de duplicados/sobrantes y unificación documentada de scripts SQL | M-02 / M-05 | Menos confusión y riesgo de editar archivos equivocados | Bajo | Gratis (con autorización, ver 1.10) |
| 3.8 | `npm install` en entorno de desarrollo/CI, ejecutar `npm test` (Jest), corregir pruebas desfasadas y añadir CI con GitHub Actions (`npm run check` + `npm test`) | M-03 | Red de seguridad real en cada push/PR | Medio | Gratis (minutos gratuitos de Actions según plan; verificar plan vigente) |
| 3.9 | Pruebas E2E del panel con Playwright o jsdom (dependencias de desarrollo) y checklist manual para QR/chat/Nova/extensión | M-04 | Evita regresiones visuales/flujo | Medio | Gratis (sin servicios de pago) |
| 3.10 | Revisar CSP/headers tras quitar scripts inline si se desea (`helmet` ya activo) | S-06 | Defensa en profundidad XSS | Bajo/Medio | Gratis |

---

## 6. Fase 4 — Evolución funcional (requiere decisión y puede implicar costos)

Estas propuestas **no se implementan** sin autorización expresa; se listan con costo y alternativas para decidir.

| Propuesta | Qué aporta | Costo | Alternativa gratuita / actual | Qué autorizar |
|---|---|---|---|---|
| **API oficial de WhatsApp Cloud API (Meta)** en lugar de Evolution API | Mayor estabilidad, plantillas oficiales, métricas; elimina el riesgo de ban por conexión no oficial | Meta cobra por conversación/plantilla según país y categoría (tarifas vigentes a consultar); puede requerir número dedicado y verificación de negocio | Mantener Evolution API en Railway (costo del hosting actual) | Presupuesto, cuenta Meta Business, número y migración |
| **Proveedor de IA de pago** (planes de Gemini/OpenAI/Anthropic) | Más cuota, modelos superiores, menor latencia | Suscripción o pago por uso según proveedor (consultar tarifas vigentes) | Mantener el proveedor configurado y/o Ollama local (requiere servidor propio) | Clave/suscripción nueva |
| **Búsqueda web gestionada** (API de búsqueda) para Nova | Resultados más fiables que el scraping actual | Pago por búsqueda o plan mensual | Mantener búsqueda actual o desactivar la herramienta | Clave/servicio nuevo |
| **Publicar la extensión en Chrome Web Store** | Distribución e instalación sencilla | Tarifa de registro de desarrollador de Chrome Web Store (pago único vigente, verificar) | Cargar descomprimida como hoy | Cuenta de desarrollador y pago |
| **Plan Pro de Vercel** | Cron nativo, más límites de ejecución/logs | Suscripción mensual | Mantener `pg_cron` de Supabase (funciona en plan gratuito) | Suscripción |
| **Plan Pro de Supabase** | Backups con retención/PITR, más recursos | Suscripción mensual | Respaldos manuales con `pg_dump` (gratis) | Suscripción |
| **Monitoreo de errores (p. ej. Sentry)** | Alertas y seguimiento de errores en tiempo real | Plan gratuito con límites; plan pago para más volumen | Logs de Vercel/Supabase y alertas por revisión periódica | Cuenta/servicio externo |
| **Multi-instancia / multi-número** | Atender varios números | Hosting adicional de Evolution y posible plan de pago | Instancia única actual `whatsapp-bot` | Infraestructura y diseño |

---

## 7. Validación y despliegue (aplicable a cada fase)

### 7.1 Antes de desplegar

1. `npm run check` en verde (hoy **256/256**).
2. `npm ci && npm test` (hoy **92/92 en 11 suites**).
3. Revisión de `git diff` sin secretos ni archivos ajenos.
4. Para cambios de esquema: respaldo previo de la base (`pg_dump` o backup de Supabase) y script idempotente (`IF NOT EXISTS`, `CREATE OR REPLACE`, `ADD COLUMN IF NOT EXISTS`). La migración de la Fase 3 (`database/performance-indexes.sql`) se aplicó dos veces en producción para comprobar idempotencia.

> **Nota de ejecución:** por decisión expresa del usuario, el despliegue de las Fases 0–3 se hizo directamente en producción en lugar de un preview temporal. La verificación se realizó contra el deployment de producción (ver `04-cambios-implementados.md`).

### 7.2 En preview (deployment temporal de Vercel)

- `GET /api/dashboard/health` → `backend: UP`, `database: UP` (WhatsApp puede estar desconectado).
- `POST /api/auth/login` con credenciales válidas → 200 + token; con credenciales inválidas → 401 con `Credenciales invalidas` y el panel muestra ese mensaje sin cerrar sesión.
- `GET /api/auth/me` con token → 200.
- Abrir un archivo multimedia y revisar los logs del deployment: la URL debe mostrar `token=[Redacted]` (nunca el JWT).
- `GET /api/ruta-inexistente?token=prueba` → 404 sin `prueba` en la respuesta.
- Con WhatsApp desconectado y cola con un mensaje PENDING: ejecutar el worker (tick) y verificar en la tabla `rate_counters` que no se incrementan los contadores de minuto/hora/día ni el semáforo de concurrencia.
- Panel: cargar dashboard, clientes, conversaciones, chat, catálogo (paginación/búsqueda), Nova; comprobar consola del navegador sin errores.
- Revisar que el embudo automático y «Ver una vez» sigan pasando sus checks.

### 7.3 Despliegue a producción

1. Merge a `main` (commit descriptivo) o promoción del preview aprobado.
2. Si hay cambios de variables: actualizarlas en Vercel y redeployar (los cambios de env no aplican a deployments ya creados).
3. Verificación post-deploy: health, login, una lectura de dashboard y logs; luego monitorear 24 h los logs de Vercel y `net._http_response` de Supabase (cron 200).
4. **Rollback:** Vercel permite promover el deployment anterior de inmediato; en git, `git revert` del commit. Para cambios de BD, aplicar script de reversión preparado previamente.

### 7.4 Criterios de aceptación

- 0 fallos en `npm run check` y, cuando aplique, en `npm test`.
- Sin regresiones en los flujos críticos: login, webhook, cola/worker, embudo, «Ver una vez», catálogo, chat, Nova.
- Sin secretos en `git diff`, logs de preview ni respuestas de error.
- Métricas de operación: cola drenando dentro de los límites configurados, conexión de WhatsApp estable, 0 errores 500 repetidos.

---

## 8. Cronograma sugerido (orientativo)

| Sprint | Contenido | Dependencias |
|---|---|---|
| **Sprint 0 (hecho)** | Fase 0 aplicada y documentada | — |
| **Sprint 1** | Fase 1.1–1.5 (rotación de credenciales, admin secundaria, CORS, accesos) + reconexión de WhatsApp/cola si el usuario lo decide | Autorización del usuario; ventana de mantenimiento |
| **Sprint 2** | Fase 1.6–1.10 (extensión, token de media, limpieza de archivos) + Fase 2.1, 2.4, 2.5, 2.8 | Autorizaciones de la sección 6/1 |
| **Sprint 3** | Fase 3.1–3.4 (contactos/campañas, importación por lotes, timeout/429) + habilitar Jest/CI (3.8) | Entorno con `npm install` y CI |
| **Sprint 4** | Fase 2.2/2.3 (idempotencia/política de cupos), Fase 3.5–3.7, 3.9–3.10 | Migraciones SQL autorizadas y pruebas de carga controladas |
| **Sprint 5** | Fase 4 según decisiones de presupuesto y producto | Autorización expresa y presupuesto |

---

## 9. Riesgos del plan y mitigación

| Riesgo | Mitigación |
|---|---|
| Rotar una credencial y olvidar actualizarla en otro servicio (Evolution, cron de Supabase, Vercel) | Checklist por secreto (dónde se usa y dónde se actualiza) antes de rotar; probar en preview; ventana de mantenimiento. |
| Cambio de `JWT_SECRET` cierra sesiones activas | Avisar al equipo; el login vuelve a emitir token nuevo; hacerlo fuera de horario de atención. |
| Migraciones SQL rompen producción | Scripts idempotentes y reversibles, respaldo previo, aplicar primero en un proyecto/BD de pruebas si existe, verificar con `npm run check` (SQL) y `npm run smoke` en entorno de pruebas. |
| Cambios en el worker introducen regresiones de envío | Cubrir con checks y con pruebas de integración simuladas antes del deploy; desplegar en ventana de bajo tráfico; monitorear bitácora `queue_send*` y `rate_limit_hit`. |
| Importación/encolado masivo satura la cola o dispara anti-ban | Mantener límites y espaciado; procesar en lotes; no aumentar `MAX_MESSAGES_*` sin evaluación. |
| Dependencia de proveedores externos (Vercel/Supabase/Railway/Evolution) | Documentar variables y procedimientos; respaldos periódicos; plan de contingencia por proveedor (sección 6). |
| Extensión de Chrome se rompe si Meta cambia el DOM | Tratar como herramienta auxiliar; no depender de ella para la operación crítica; no usar simultáneamente con auto-respuesta del backend para el mismo número. |

---

## 10. Indicadores para medir la mejora

- **Seguridad:** 0 secretos en código/historial nuevo; 0 tokens en logs de preview/producción; 0 respuestas de error con query sensible.
- **Fiabilidad de cola:** porcentaje de mensajes `SENT` vs. `FAILED`; tiempo medio en cola; mensajes `PROCESSING` atascados > 5 min (debe tender a 0); `rate_limit_hit` sin envíos (debe ser 0 con WhatsApp desconectado).
- **Rendimiento:** latencia de `/api/dashboard/stats`, `/api/conversations?view=chat` y `/api/products`; tiempo de importación de 230 productos; llamadas a Evolution por tick.
- **Calidad:** `npm run check` y `npm test` en verde en cada cambio; cobertura de pruebas nuevas.

---

## 11. Decisiones que se solicitan al usuario

1. **Autorizar la rotación de la contraseña de PostgreSQL/Supabase y la actualización de `DATABASE_URL` en Vercel** (prioridad máxima, por estar expuesta en el historial de git). Definir si también se rotan `JWT_SECRET`, `CRON_SECRET`, `WEBHOOK_SECRET`, `EVOLUTION_API_KEY` y `GEMINI_API_KEY`.
2. **Autorizar desactivar/eliminar la cuenta ADMIN secundaria de prueba (id=10).**
3. **Autorizar fijar `CORS_ORIGIN`** en producción (indicar el dominio del panel y si se usará la extensión desde algún origen adicional).
4. **Autorizar la limpieza** de `public/index.html.bak`, `backend/backend/...` duplicados, `arreglo-ia (2).zip` y revisión de `fix-nombres.sql`.
5. **Decidir** si se avanza con las mejoras de la Fase 2/3 (todas sin costo) y en qué orden; en particular la política de cupos ante fallos (2.3) y el cambio de token de multimedia (1.8).
6. **Si se desea operar el envío:** reconectar WhatsApp y reanudar la cola desde el panel (acción del administrador).
7. **Cualquier propuesta de la Fase 4** (API oficial de WhatsApp, planes de IA, Chrome Web Store, planes Pro, monitoreo externo) queda supeditada a autorización expresa con presupuesto aprobado.
