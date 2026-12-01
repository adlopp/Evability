package com.evability.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Preguntas de ejemplo para empezar; la segunda activa la búsqueda en internet porque necesita comprobar cosas fuera del documento. */
private class Suggestion(val label: String, val question: String, val search: Boolean = false)

private val Suggestions = listOf(
    Suggestion("¿Está todo bien en este documento?", "Revisa el documento: ¿hay algo incorrecto, incoherente o con errores? Dime qué está bien y qué no, y por qué."),
    Suggestion("¿Hay algo desactualizado?", "¿Hay algo en el documento que esté desactualizado (leyes, normas, cifras, tecnologías…)? Compruébalo y dime qué es lo vigente hoy.", search = true),
    Suggestion("Hazme un resumen", "Hazme un resumen con lo más importante del documento."),
    Suggestion("Hazme preguntas de repaso", "Hazme 5 preguntas de repaso sobre el documento, de una en una, y corrígeme cuando conteste."),
)

/** Chat a pantalla completa con un documento: las preguntas se responden con Gemini leyendo ese PDF. */
@Composable
fun DocChatScreen(doc: DocInfo, store: Store, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    val session = remember(doc.id) { Gemini.ChatSession(Prefs.geminiKey, store.pdfFile(doc.id), doc.name) }
    val messages = remember(doc.id) { mutableStateListOf<Gemini.ChatMsg>() }
    val listState = rememberLazyListState()
    var input by remember { mutableStateOf("") }
    var search by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var stage by remember { mutableStateOf("") }
    var partial by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var job by remember { mutableStateOf<Job?>(null) }

    /** Si falla o se cancela, la pregunta vuelve al cuadro de texto para poder reenviarla (sin dejar dos mensajes seguidos de la persona). */
    fun giveBack() {
        val last = messages.lastOrNull()
        if (last != null && last.fromUser) {
            messages.removeAt(messages.lastIndex)
            if (input.isBlank()) input = last.text
        }
    }

    fun send(text: String, useSearch: Boolean) {
        val q = text.trim()
        if (q.isEmpty() || busy) return
        messages.add(Gemini.ChatMsg(true, q))
        input = ""
        error = null
        busy = true
        partial = ""
        stage = "Preparando el documento…"
        val history = messages.toList()
        job = scope.launch {
            try {
                val r = withContext(Dispatchers.IO) { session.ask(history, useSearch, { st, _ -> stage = st }, { partial = it }) }
                messages.add(r)
            } catch (e: CancellationException) {
                giveBack()
                throw e
            } catch (e: Gemini.GeminiException) {
                giveBack(); error = e.message ?: "Error desconocido"
            } catch (e: java.net.SocketTimeoutException) {
                giveBack(); error = "Gemini tardó demasiado en responder. Inténtalo de nuevo."
            } catch (e: java.io.IOException) {
                giveBack(); error = "No se pudo conectar. ¿Tienes conexión a internet?"
            } catch (e: Exception) {
                giveBack(); error = "No se pudo obtener la respuesta"
            } finally {
                busy = false
                partial = ""
            }
        }
    }

    // Al llegar mensajes o texto nuevo, la conversación baja hasta el final.
    LaunchedEffect(messages.size, busy, partial.length, error) {
        val count = listState.layoutInfo.totalItemsCount
        if (count > 0) listState.scrollToItem(count - 1)
    }

    Dialog(onDismissRequest = { job?.cancel(); onDismiss() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.fillMaxSize().background(Bg).statusBarsPadding().navigationBarsPadding().imePadding().padding(bottom = 20.dp)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { job?.cancel(); onDismiss() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Cerrar el chat", tint = OnSurface) }
                Column(Modifier.weight(1f)) {
                    Text(doc.name, fontWeight = FontWeight.SemiBold, fontSize = 17.sp, color = OnSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text("Chat con este documento", fontSize = 13.sp, color = OnSurfaceDim)
                }
            }

            LazyColumn(
                Modifier.weight(1f).fillMaxWidth(), state = listState,
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (messages.isEmpty() && !busy) {
                    item {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text("Pregúntame lo que quieras sobre «${doc.name}»: si algo está bien, qué significa un apartado, si hay algo desactualizado…", color = OnSurfaceDim, fontSize = 15.sp)
                            Suggestions.forEach { s ->
                                Surface(
                                    onClick = { if (s.search) search = true; send(s.question, s.search || search) },
                                    shape = RoundedCornerShape(14.dp), color = Surface1, border = BorderStroke(1.dp, Outline), modifier = Modifier.fillMaxWidth(),
                                ) { Text(s.label, Modifier.padding(horizontal = 14.dp, vertical = 12.dp), color = OnSurface, fontSize = 15.sp) }
                            }
                        }
                    }
                }
                items(messages.size) { i -> Bubble(messages[i]) }
                if (busy) {
                    item {
                        if (partial.isBlank()) {
                            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 4.dp)) {
                                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Accent)
                                Spacer(Modifier.width(10.dp))
                                Text(stage, color = OnSurfaceDim, fontSize = 14.sp)
                            }
                        } else {
                            Bubble(Gemini.ChatMsg(false, partial))
                        }
                    }
                }
                error?.let { msg ->
                    item {
                        Column {
                            Text(msg, color = ChatDanger, fontSize = 14.sp)
                            if (Prefs.geminiKey.isBlank()) Text("Pon tu clave de Gemini en Ajustes.", color = OnSurfaceDim, fontSize = 13.sp)
                        }
                    }
                }
            }

            Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                Switch(checked = search, onCheckedChange = { search = it }, enabled = !busy)
                Spacer(Modifier.width(10.dp))
                Column {
                    Text("Buscar en internet", color = OnSurface, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    Text("Para comprobar si algo está desactualizado (tarda más)", color = OnSurfaceDim, fontSize = 12.sp)
                }
            }
            Row(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.Bottom) {
                OutlinedTextField(
                    value = input, onValueChange = { input = it }, modifier = Modifier.weight(1f),
                    placeholder = { Text("Escribe tu pregunta…") }, maxLines = 4, shape = RoundedCornerShape(22.dp), enabled = !busy,
                )
                Spacer(Modifier.width(6.dp))
                if (busy) {
                    IconButton(onClick = { job?.cancel() }) { Icon(Icons.Default.Stop, contentDescription = "Parar", tint = Accent) }
                } else {
                    IconButton(onClick = { send(input, search) }, enabled = input.isNotBlank()) {
                        Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "Enviar", tint = if (input.isNotBlank()) Accent else OnSurfaceDim)
                    }
                }
            }
        }
    }
}

private val ChatDanger: androidx.compose.ui.graphics.Color get() = if (IsLight) androidx.compose.ui.graphics.Color(0xFFC62828) else androidx.compose.ui.graphics.Color(0xFFFF6B6B)

@Composable
private fun Bubble(m: Gemini.ChatMsg) {
    val ctx = LocalContext.current
    Box(Modifier.fillMaxWidth(), contentAlignment = if (m.fromUser) Alignment.CenterEnd else Alignment.CenterStart) {
        if (m.fromUser) {
            Surface(shape = RoundedCornerShape(18.dp, 18.dp, 4.dp, 18.dp), color = Accent, modifier = Modifier.widthIn(max = 520.dp)) {
                Text(m.text, Modifier.padding(horizontal = 14.dp, vertical = 10.dp), color = OnAccent, fontSize = 15.sp)
            }
        } else {
            Surface(
                shape = RoundedCornerShape(18.dp, 18.dp, 18.dp, 4.dp), color = Surface1, border = BorderStroke(1.dp, Outline),
                modifier = Modifier.widthIn(max = 640.dp),
            ) {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                    SelectionContainer { Text(markdown(m.text), color = OnSurface, fontSize = 15.sp, lineHeight = 22.sp) }
                    if (m.sources.isNotEmpty()) {
                        Spacer(Modifier.size(6.dp))
                        Text("Fuentes", color = OnSurfaceDim, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                        m.sources.take(6).forEach { (title, url) ->
                            Text(
                                title, color = Accent, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.fillMaxWidth().clickable { openUrl(ctx, url) }.padding(vertical = 3.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Markdown sencillo de Gemini → texto con estilo: títulos, **negritas** y listas con viñeta. */
private fun markdown(src: String): AnnotatedString = buildAnnotatedString {
    src.lines().forEachIndexed { i, raw ->
        if (i > 0) append("\n")
        var line = raw.trimEnd()
        val heading = line.trimStart().startsWith("#")
        if (heading) line = line.trimStart().trimStart('#').trim()
        val bullet = Regex("""^\s*[-*•]\s+""").find(line)
        if (bullet != null && !line.trimStart().startsWith("**")) line = "•  " + line.substring(bullet.range.last + 1)
        val parts = line.split("**")
        parts.forEachIndexed { k, part ->
            val bold = heading || k % 2 == 1
            if (bold) withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(part) } else append(part)
        }
    }
}
