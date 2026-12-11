package com.github.dineug.erdeditorintellijplugin.editor

import com.fasterxml.jackson.annotation.JsonInclude
import tools.jackson.core.StreamReadConstraints
import tools.jackson.core.StreamWriteConstraints
import tools.jackson.core.json.JsonFactory
import tools.jackson.databind.DeserializationFeature
import tools.jackson.databind.JsonNode
import tools.jackson.databind.json.JsonMapper
import tools.jackson.module.kotlin.kotlinModule
import java.util.concurrent.atomic.AtomicReference

/**
 * JSON and JavaScript plumbing for the webview bridge.
 *
 * Deliberately free of any JCEF or IntelliJ dependency: this is the part of the bridge whose
 * correctness is subtle enough to need unit tests, and those must run without booting an IDE.
 */
object WebviewScripts {
    const val DOMAIN = "erd-editor-jetbrains-plugin"
    const val PLUGIN_URL = "https://$DOMAIN/index.html"

    // Jackson 2's defaults, which the bridge was written against: Jackson 3 sorts properties,
    // escapes '/', refuses null for a primitive and nests 500 deep, not 1000. A save carries the
    // whole document as one string, which Jackson caps at 100,000,000 characters by default.
    val mapper: JsonMapper = JsonMapper.builder(
        JsonFactory.builderWithJackson2Defaults()
            .streamReadConstraints(
                StreamReadConstraints.builder().maxStringLength(Int.MAX_VALUE).maxNestingDepth(1000).build()
            )
            .streamWriteConstraints(StreamWriteConstraints.builder().maxNestingDepth(1000).build())
            .build()
    )
        .configureForJackson2()
        .addModule(kotlinModule())
        .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
        .changeDefaultPropertyInclusion { JsonInclude.Value.construct(JsonInclude.Include.NON_NULL, JsonInclude.Include.NON_NULL) }
        .build()

    /**
     * Builds the `window.postMessage` call, embedding [json] as a JS *string literal*.
     *
     * It must not be spliced into a template literal. JSON escaping covers only `"`, `\` and control
     * characters, so a backtick or `${'$'}{` in any table name, comment or default value survives
     * verbatim: inside `String.raw` a single backtick aborted the whole script - leaving the editor
     * permanently blank, because the web app attaches itself only while handling
     * webviewInitialValueCommand - and `${'$'}{...}` was evaluated as JavaScript.
     *
     * Encoding the JSON text a second time yields a correctly escaped literal. U+2028/U+2029 are
     * legal inside JSON strings but not inside JS string literals, so they are escaped explicitly.
     */
    fun postMessageScript(json: String): String {
        val literal = mapper.writeValueAsString(json)
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
        return "window.postMessage(JSON.parse($literal), 'https://$DOMAIN')"
    }

    private fun encode(command: WebviewBridgeCommand) =
        postMessageScript(mapper.writeValueAsString(command))

    /** One batch's script, encoded by the first consumer that reads it while the others wait. */
    private class EncodedReplication(val actions: JsonNode, command: WebviewBridgeCommand.Replication) {
        val script: String by lazy(LazyThreadSafetyMode.SYNCHRONIZED) { encode(command) }
    }

    // Shared by every page's script consumer. It keeps the latest batch, script included, until the
    // next batch replaces it, so at most one batch outlives its delivery.
    private val lastReplication = AtomicReference<EncodedReplication?>()

    /**
     * The script that posts [command] to a page. A replication batch relayed to several pages is
     * encoded once while it is the latest batch, however many consumers ask for it at the same time;
     * a batch another one replaced in between is encoded again.
     */
    fun scriptFor(command: WebviewBridgeCommand): String {
        if (command !is WebviewBridgeCommand.Replication) return encode(command)

        val actions = command.payload.actions
        val encoded = lastReplication.updateAndGet { last ->
            if (last?.actions === actions) last else EncodedReplication(actions, command)
        }
        return encoded!!.script
    }
}
