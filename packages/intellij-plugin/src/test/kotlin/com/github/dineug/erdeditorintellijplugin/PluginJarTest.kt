package com.github.dineug.erdeditorintellijplugin

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.lang.reflect.InvocationTargetException
import java.net.URI
import java.net.URLClassLoader
import java.nio.file.Path
import java.util.zip.ZipFile
import kotlin.io.path.Path

/**
 * The jar relocatedJar builds, the one buildPlugin's zip and every sandbox but the test ones carry.
 * From 2026.3 a plugin sees no Jackson 2 of the platform's, and 2025.2 ships no Jackson 3, so the
 * jar brings its own under the plugin's package and runs here in a class loader holding only it and
 * the platform's Kotlin, as 2026.3 loads it.
 */
class PluginJarTest {
    private val jar: Path = Path(
        System.getProperty("erd.pluginJar") ?: error("erd.pluginJar is unset: run this through ./gradlew test"),
    )

    private val pluginPrefix = "com/github/dineug/erdeditorintellijplugin/"
    private val jacksonPrefix = "${pluginPrefix}jackson/"
    private val jacksonPackage = "com.github.dineug.erdeditorintellijplugin.jackson."

    @Test
    fun `bundles Jackson only under the plugin's package, and no Kotlin`() {
        ZipFile(jar.toFile()).use { zip ->
            val names = zip.entries().asSequence().map { it.name }.toList()

            assertEquals(emptyList<String>(), names.filter { it.startsWith("com/fasterxml/") || it.startsWith("tools/") })
            assertEquals(emptyList<String>(), names.filter { it.startsWith("kotlin/") })
            for (name in listOf(
                "META-INF/plugin.xml",
                "${jacksonPrefix}core/json/JsonFactory.class",
                "${jacksonPrefix}databind/ObjectMapper.class",
                "${jacksonPrefix}annotation/JsonSubTypes.class",
                "${jacksonPrefix}module/kotlin/ExtensionsKt.class",
            )) {
                assertTrue("$name is in the jar", name in names)
            }

            val stillNamingJackson = names
                .filter { it.startsWith(pluginPrefix) && !it.startsWith(jacksonPrefix) && it.endsWith(".class") }
                .filter { name ->
                    val bytes = String(zip.getInputStream(zip.getEntry(name)).use { it.readBytes() }, Charsets.ISO_8859_1)
                    listOf("com/fasterxml/jackson", "com.fasterxml.jackson", "tools/jackson", "tools.jackson").any { it in bytes }
                }
            assertEquals(emptyList<String>(), stillNamingJackson)
        }
    }

    @Test
    fun `parses bridge commands and hub frames where the platform shows no Jackson`() {
        isolatedLoader().use { loader ->
            for (name in listOf("tools.jackson.databind.ObjectMapper", "com.fasterxml.jackson.annotation.JsonSubTypes")) {
                assertThrows(name, ClassNotFoundException::class.java) { Class.forName(name, false, loader) }
            }

            val scripts = loader.loadClass("com.github.dineug.erdeditorintellijplugin.editor.WebviewScripts")
            val webviewScripts = scripts.getField("INSTANCE").get(null)
            val mapper = scripts.getMethod("getMapper").invoke(webviewScripts)
            assertTrue(mapper.javaClass.name, mapper.javaClass.name.startsWith(jacksonPackage))

            val hostCommand = loader.loadClass("com.github.dineug.erdeditorintellijplugin.editor.HostBridgeCommand")
            val readValue = mapper.javaClass.getMethod("readValue", String::class.java, Class::class.java)

            // changed is absent, so only the Kotlin module's default parameter can make it true.
            val save = readValue.invoke(mapper, """{"type":"hostSaveValueCommand","payload":{"value":"{}"}}""", hostCommand)
            val savePayload = property(save, "payload")
            assertEquals("{}", property(savePayload, "value"))
            assertEquals(true, property(savePayload, "changed"))

            val replication = readValue.invoke(
                mapper,
                """{"type":"hostSaveReplicationCommand","payload":{"actions":[{"a":null}]}}""",
                hostCommand,
            )
            assertEquals("""[{"a":null}]""", property(property(replication, "payload"), "actions").toString())

            val script = scripts.getMethod("postMessageScript", String::class.java)
                .invoke(webviewScripts, """{"value":"`"}""") as String
            assertEquals(
                """window.postMessage(JSON.parse("{\"value\":\"`\"}"), 'https://erd-editor-jetbrains-plugin')""",
                script,
            )

            val hubJsonClass = loader.loadClass("com.github.dineug.erdeditorintellijplugin.hub.HubJson")
            val hubJson = hubJsonClass.getField("INSTANCE").get(null)
            val parse = hubJsonClass.getMethod("parse", String::class.java)
            val frame = """{"a":[1,2.5,null,"\u0000"]}"""
            val stringify = hubJsonClass.methods.single { it.name == "stringify" && it.parameterCount == 1 }
            assertEquals(frame, stringify.invoke(hubJson, parse.invoke(hubJson, frame)))

            // The refusal goes through JacksonException, Jackson's own exception, caught and rethrown.
            val refused = assertThrows(InvocationTargetException::class.java) { parse.invoke(hubJson, "{") }
            assertEquals("com.github.dineug.erdeditorintellijplugin.hub.JsonNotParsed", refused.cause!!.javaClass.name)
        }
    }

    /**
     * The jar and the platform's Kotlin (stdlib and reflect, which the Kotlin module calls), over the
     * JDK alone. Each Kotlin jar is found by the jar: URL of a class file it holds, since the platform's
     * class loader, which the tests run under, gives its classes no code source.
     */
    private fun isolatedLoader(): URLClassLoader {
        val kotlinJars = listOf("kotlin/Unit.class", "kotlin/reflect/full/KClasses.class").map { resource ->
            val url = ClassLoader.getSystemResource(resource)?.toString() ?: error("$resource is not on the test class path")
            assertTrue(url, url.startsWith("jar:") && "!/" in url)
            Path.of(URI(url.removePrefix("jar:").substringBefore("!/")))
        }
        return URLClassLoader(
            (listOf(jar) + kotlinJars).distinct().map { it.toUri().toURL() }.toTypedArray(),
            ClassLoader.getPlatformClassLoader(),
        )
    }

    private fun property(target: Any, name: String): Any =
        target.javaClass.getMethod("get" + name.replaceFirstChar { it.uppercase() }).invoke(target)
}
