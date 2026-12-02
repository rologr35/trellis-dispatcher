## Contexto

{{Qué pasa hoy, con lo medido o lo leído, y por qué cambia.}}

Depende de: {{las issues que se cierran antes (owner/repo#n), o un tag o una decisión que confirma una persona; la línea se borra si no hay}}

## Plan aprobado

1. {{Un paso que cabe en un commit, con el fichero o la función que cambia.}}

Fuera de alcance:
- {{Lo que un lector esperaría aquí y se queda fuera}}. Fuente: {{la issue, la decisión o la medida que lo deja fuera; la lista se borra si no hay nada}}.

## Capas y ficheros

- {{Cada fichero que cambia, con su ruta desde la raíz del repositorio, entre acentos graves.}}
- **Nuevos**: {{los ficheros que esto añade, entre acentos graves; la línea se borra si no hay}}

## Riesgos

Gates: {{ninguno, o los nombres de los [gate] cuyos ficheros toca, separados por comas}}

Necesita: {{lo que una ejecución no puede tomar: una credencial, un paso de una persona; la línea se borra si no hay nada}}

{{El trinquete que afloja, qué se puede romper y por qué se acepta.}}

## Verificación

- {{Cada prueba o comando, con el resultado que demuestra el cambio.}}

{{La clase mide solo la complejidad. S: el cambio sigue un patrón que ya está en el árbol. M: una pieza nueva (un comando, un endpoint, una pantalla) por las capas que necesita, junto a un patrón que sigue. L: un concepto nuevo del dominio, un cambio en todos los consumidores de uno, o un fallo sin causa conocida. Un gate nunca la sube: lo que un gate pide (la decisión de una persona, la revisión más honda, el modelo, la mezcla), lo pide en cualquier clase. Esta línea se borra.}}

Complejidad: S
