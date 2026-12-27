#include <napi.h>
#include <ghostty/vt.h>
#include <algorithm>
#include <memory>
#include <string>
#include <type_traits>
#include <unordered_map>
#include <utility>
#include <vector>

// Server screens answer live PTY queries. View screens render and encode input.
class Screen : public Napi::ObjectWrap<Screen> {
  GhosttyTerminal vt{};
  GhosttyRenderState state{};
  GhosttyRenderStateRowIterator rows{};
  GhosttyRenderStateRowCells cells{};
  GhosttyKeyEncoder keyboard{};
  GhosttyKeyEvent key{};
  GhosttyMouseEncoder mouse{};
  GhosttyMouseEvent mouseEvent{};
  bool renderLinks = false;
  std::string replies;
  struct Status { const char* state; std::string app; const char* kind; };
  std::vector<Status> reports;
  // Match terminal-metrics.ts before the first renderer resize.
  GhosttySizeReportSize geometry{24, 80, 8, 20};

  void check(GhosttyResult result) {
    if (result != GHOSTTY_SUCCESS)
      throw Napi::Error::New(Env(), "libghostty-vt error " + std::to_string(result));
  }

  static void reply(GhosttyTerminal, void* context, const uint8_t* data, size_t len) {
    static_cast<Screen*>(context)->replies.append(reinterpret_cast<const char*>(data), len);
  }

  // The session indicator belongs to the foreground program. A nested record
  // (e.g. one Claude worker finishing) must not overwrite its parent's state.
  static void programStatus(GhosttyTerminal, void* context, const GhosttyTerminalProgramStatus* report) {
    if (report->id.len) return;
    const char* state;
    switch (report->state) {
      case GHOSTTY_PROGRAM_STATUS_STATE_IDLE: state = "idle"; break;
      case GHOSTTY_PROGRAM_STATUS_STATE_WORKING: state = "working"; break;
      case GHOSTTY_PROGRAM_STATUS_STATE_BLOCKED: state = "blocked"; break;
      case GHOSTTY_PROGRAM_STATUS_STATE_DONE: state = "done"; break;
      case GHOSTTY_PROGRAM_STATUS_STATE_ERROR: state = "error"; break;
      case GHOSTTY_PROGRAM_STATUS_STATE_CLEAR: state = "clear"; break;
      default: return;
    }
    // Only pass the protocol's coarse reason, never msg, title or prompt text.
    const char* kind = nullptr;
    if (report->state == GHOSTTY_PROGRAM_STATUS_STATE_BLOCKED) {
      switch (report->kind) {
        case GHOSTTY_PROGRAM_STATUS_KIND_PERMISSION: kind = "permission"; break;
        case GHOSTTY_PROGRAM_STATUS_KIND_QUESTION: kind = "question"; break;
        case GHOSTTY_PROGRAM_STATUS_KIND_AUTH: kind = "auth"; break;
        default: break;
      }
    }
    const auto app = report->app;
    static_cast<Screen*>(context)->reports.push_back({
      state, app.len ? std::string(reinterpret_cast<const char*>(app.ptr), app.len) : "", kind
    });
  }

  static bool attributes(GhosttyTerminal, void*, GhosttyDeviceAttributes* out) {
    *out = {};
    out->primary.conformance_level = GHOSTTY_DA_CONFORMANCE_VT220;
    out->primary.features[0] = 22; // ANSI color
    out->primary.num_features = 1;
    return true;
  }

  static bool dark(GhosttyTerminal, void*, GhosttyColorScheme* scheme) {
    *scheme = GHOSTTY_COLOR_SCHEME_DARK;
    return true;
  }

  static bool dimensions(GhosttyTerminal, void* context, GhosttySizeReportSize* out) {
    *out = static_cast<Screen*>(context)->geometry;
    return true;
  }

  static GhosttyColorRgb rgb(unsigned n) {
    return {uint8_t(n >> 16), uint8_t(n >> 8), uint8_t(n)};
  }

  static unsigned packed(GhosttyColorRgb c) { return (c.r << 16) | (c.g << 8) | c.b; }

  void configure(bool headless) {
    renderLinks = !headless;
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_USERDATA, this));
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_WRITE_PTY, (const void*)reply));
    if (headless) check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_PROGRAM_STATUS, (const void*)programStatus));
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_DEVICE_ATTRIBUTES, (const void*)attributes));
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_COLOR_SCHEME, (const void*)dark));
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_SIZE, (const void*)dimensions));
    size_t bytes = headless ? 262144 : 10000000, lines = headless ? 100 : 5000;
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &bytes));
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES, &lines));
    const unsigned ansi[] = {0x1e1e2e,0xf38ba8,0xa6e3a1,0xf9e2af,0x89b4fa,0xcba6f7,0x94e2d5,0xcdd6f4,
                             0x9399b2,0xff9eb6,0xb5edb1,0xffebc2,0xa3c7ff,0xdebaff,0xa6f0e4,0xffffff};
    GhosttyColorRgb palette[256], fg = rgb(0xffffff), bg = rgb(0x282c34), cursor = rgb(0xffffff);
    ghostty_color_palette_default(palette);
    for (unsigned i = 0; i < 16; ++i) palette[i] = rgb(ansi[i]);
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, palette));
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &fg));
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &bg));
    check(ghostty_terminal_set(vt, GHOSTTY_TERMINAL_OPT_COLOR_CURSOR, &cursor));
  }

  void release() {
    if (!vt) return;
    if (mouseEvent) ghostty_mouse_event_free(mouseEvent);
    if (mouse) ghostty_mouse_encoder_free(mouse);
    if (key) ghostty_key_event_free(key);
    if (keyboard) ghostty_key_encoder_free(keyboard);
    if (cells) ghostty_render_state_row_cells_free(cells);
    if (rows) ghostty_render_state_row_iterator_free(rows);
    if (state) ghostty_render_state_free(state);
    ghostty_terminal_free(vt);
    vt = nullptr;
  }

  bool mode(GhosttyMode id) {
    GhosttyTerminalModeConfig config{id, false};
    check(ghostty_terminal_get(vt, GHOSTTY_TERMINAL_DATA_MODE, &config));
    return config.value;
  }

  bool tracksMouse(const GhosttyTerminalScrollbar& bar) {
    bool tracking = false;
    check(ghostty_terminal_get(vt, GHOSTTY_TERMINAL_DATA_MOUSE_TRACKING, &tracking));
    return tracking && bar.offset + bar.len >= bar.total;
  }

  void scroll(int delta, bool bottom = false) {
    GhosttyTerminalScrollViewport move{};
    move.tag = bottom ? GHOSTTY_TERMINAL_SCROLL_VIEWPORT_BOTTOM : GHOSTTY_TERMINAL_SCROLL_VIEWPORT_DELTA;
    move.value.delta = delta;
    check(ghostty_terminal_scroll_viewport(vt, move));
  }

  Napi::Value write(const Napi::CallbackInfo& args) {
    const auto data = args[0].As<Napi::String>().Utf8Value();
    replies.clear();
    ghostty_terminal_vt_write(vt, reinterpret_cast<const uint8_t*>(data.data()), data.size());
    // Dispatch only after the VT parser returns. Replayed view history never
    // produces status events or sends capability replies to the PTY.
    if (!reports.empty()) {
      const auto batch = std::exchange(reports, {});
      if (args[1].IsFunction()) {
        auto receive = args[1].As<Napi::Function>();
        for (const auto& report : batch) {
          auto state = Napi::String::New(args.Env(), report.state);
          auto app = Napi::String::New(args.Env(), report.app);
          if (report.kind) receive.Call({state, app, Napi::String::New(args.Env(), report.kind)});
          else receive.Call({state, app});
        }
      }
    }
    return Napi::String::New(args.Env(), replies);
  }

  // Let the VT parser handle split OSC 0/2 writes and both BEL and ST endings.
  Napi::Value title(const Napi::CallbackInfo& args) {
    GhosttyString value{};
    check(ghostty_terminal_get(vt, GHOSTTY_TERMINAL_DATA_TITLE, &value));
    if (!value.len) return Napi::String::New(args.Env(), "");
    return Napi::String::New(args.Env(), reinterpret_cast<const char*>(value.ptr), value.len);
  }

  // When the beginning of the PTY stream is gone, a replay can start in the
  // middle of an escape sequence or miss a full-screen app's initial paint.
  Napi::Value snapshot(const Napi::CallbackInfo& args) {
    GhosttyFormatter raw{};
    check(ghostty_formatter_terminal_new(nullptr, &raw, vt));
    std::unique_ptr<std::remove_pointer_t<GhosttyFormatter>, decltype(&ghostty_formatter_free)>
      formatter(raw, ghostty_formatter_free);
    GhosttyFormatterFormat format = GHOSTTY_FORMATTER_FORMAT_VT;
    GhosttyFormatterExtras extras = GHOSTTY_FORMATTER_EXTRAS_ALL;
    check(ghostty_formatter_set(raw, GHOSTTY_FORMATTER_OPT_EMIT, &format));
    check(ghostty_formatter_set(raw, GHOSTTY_FORMATTER_OPT_EXTRAS, &extras));
    size_t size = 0;
    const auto result = ghostty_formatter_format_buf(raw, nullptr, 0, &size);
    if (result != GHOSTTY_OUT_OF_SPACE) check(result);
    if (!size || size > 512 * 1024) return args.Env().Undefined();
    std::string data(size, '\0');
    check(ghostty_formatter_format_buf(raw, reinterpret_cast<uint8_t*>(data.data()), size, &size));
    return Napi::String::New(args.Env(), data.data(), size);
  }

  Napi::Value resize(const Napi::CallbackInfo& args) {
    int w = args[0].As<Napi::Number>().Int32Value(), h = args[1].As<Napi::Number>().Int32Value();
    if (w < 2 || h < 1 || w > 4096 || h > 4096 || w*h > 1000000)
      throw Napi::RangeError::New(args.Env(), "Invalid terminal dimensions");
    int cw = args[2].As<Napi::Number>().Int32Value(), ch = args[3].As<Napi::Number>().Int32Value();
    if (cw < 1 || ch < 1 || cw > 512 || ch > 512)
      throw Napi::RangeError::New(args.Env(), "Invalid cell dimensions");
    replies.clear();
    geometry = {uint16_t(h), uint16_t(w), uint32_t(cw), uint32_t(ch)};
    check(ghostty_terminal_resize(vt, w, h, cw, ch));
    GhosttyMouseEncoderSize size{};
    size.size = sizeof(size);
    size.screen_width = w*cw;
    size.screen_height = h*ch;
    size.cell_width = cw;
    size.cell_height = ch;
    check(ghostty_mouse_encoder_set(mouse, GHOSTTY_MOUSE_ENCODER_OPT_SIZE, &size));
    return Napi::String::New(args.Env(), replies);
  }

  // OSC 8 labels need not contain the address. Use the VT's current grid so
  // overwrites, reflow and scrolling update the target along with the label.
  std::string hyperlink(unsigned x, unsigned y) {
    GhosttyPoint point{};
    point.tag = GHOSTTY_POINT_TAG_VIEWPORT;
    point.value.coordinate.x = x;
    point.value.coordinate.y = y;
    GhosttyGridRef ref{};
    if (ghostty_terminal_grid_ref(vt, point, &ref) != GHOSTTY_SUCCESS) return {};
    uint8_t uri[8192];
    size_t len = 0;
    if (ghostty_grid_ref_hyperlink_uri(&ref, uri, sizeof(uri), &len) != GHOSTTY_SUCCESS) return {};
    return std::string(reinterpret_cast<const char*>(uri), len);
  }

  // Merge adjacent cells of the same style and target. Keep multibyte graphemes in
  // their own grid slots so font fallback cannot shift following columns.
  Napi::Array row(Napi::Env env, GhosttyColorRgb fg, GhosttyColorRgb bg, unsigned y, bool links) {
    check(ghostty_render_state_row_get(rows, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &cells));
    auto runs = Napi::Array::New(env);
    unsigned index = 0, width = 0, lastFg = 0, lastBg = 0, flags = 0;
    std::string text, href;
    auto flush = [&]() {
      if (!width) return;
      auto run = Napi::Object::New(env);
      run.Set("text", text);
      run.Set("width", width);
      run.Set("fg", lastFg);
      run.Set("bg", lastBg);
      run.Set("flags", flags);
      if (!href.empty()) run.Set("href", href);
      runs.Set(index++, run);
      width = 0;
      text.clear();
    };
    unsigned column = 0;
    while (ghostty_render_state_row_cells_next(cells)) {
      const auto x = column++;
      GhosttyCell cell{};
      GhosttyCellWide wide{};
      GhosttyStyle style{};
      check(ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW, &cell));
      check(ghostty_cell_get(cell, GHOSTTY_CELL_DATA_WIDE, &wide));
      if (wide == GHOSTTY_CELL_WIDE_SPACER_TAIL) continue;
      if (links) {
        bool linked = false;
        check(ghostty_cell_get(cell, GHOSTTY_CELL_DATA_HAS_HYPERLINK, &linked));
        auto next = linked ? hyperlink(x, y) : std::string{};
        if (next != href) {
          flush();
          href = std::move(next);
        }
      }
      check(ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE, &style));
      GhosttyColorRgb ink{}, paper{};
      if (ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR, &ink) != GHOSTTY_SUCCESS) ink = fg;
      if (ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR, &paper) != GHOSTTY_SUCCESS) paper = bg;
      if (style.flags & GHOSTTY_STYLE_FLAG_INVERSE) std::swap(ink, paper);
      if (style.flags & GHOSTTY_STYLE_FLAG_INVISIBLE) ink = paper;
      uint8_t bytes[64];
      GhosttyBuffer buf{bytes, sizeof(bytes), 0};
      std::string extra;
      auto result = ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8, &buf);
      if (result == GHOSTTY_OUT_OF_SPACE) {
        extra.resize(buf.len);
        buf = {reinterpret_cast<uint8_t*>(extra.data()), extra.size(), 0};
        result = ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8, &buf);
      }
      check(result);
      // A wide glyph that wraps with one cell left paints a blank, but it
      // doesn't insert a space in the middle of a URL or file name.
      const bool spacer = wide == GHOSTTY_CELL_WIDE_SPACER_HEAD;
      if (spacer || buf.len > 1 || packed(ink) != lastFg || packed(paper) != lastBg || style.flags != flags) flush();
      lastFg = packed(ink);
      lastBg = packed(paper);
      flags = style.flags;
      width += wide == GHOSTTY_CELL_WIDE_WIDE ? 2 : 1;
      if (spacer) flush();
      else if (buf.len) text.append(reinterpret_cast<char*>(buf.ptr), buf.len);
      else text += ' ';
      if (buf.len > 1) flush();
    }
    flush();
    return runs;
  }

  Napi::Value frame(const Napi::CallbackInfo& args) {
    auto env = args.Env();
    auto frame = Napi::Object::New(env);
    check(ghostty_render_state_update(state, vt));
    GhosttyRenderStateCursor cursor{};
    cursor.size = sizeof(cursor);
    GhosttyColorRgb fg{}, bg{};
    GhosttyTerminalScrollbar bar{};
    check(ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLOR_FOREGROUND, &fg));
    check(ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLOR_BACKGROUND, &bg));
    check(ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_CURSOR, &cursor));
    check(ghostty_terminal_get(vt, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &bar));
    frame.Set("offset", double(bar.offset));
    frame.Set("total", double(bar.total));
    if (tracksMouse(bar)) {
      frame.Set("mouseTracking", mode(GHOSTTY_MODE_MOUSE_EVENT_ANY) ? "motion" :
        mode(GHOSTTY_MODE_MOUSE_EVENT_BUTTON) ? "drag" : "click");
    }
    frame.Set("x", cursor.viewport_has_value ? int(cursor.viewport_x) : -1);
    frame.Set("y", cursor.viewport_has_value ? int(cursor.viewport_y) : -1);
    frame.Set("cursor", cursor.visible && cursor.viewport_has_value);
    frame.Set("background", packed(bg));
    auto lines = Napi::Array::New(env);
    auto wraps = Napi::Array::New(env);
    check(ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &rows));
    unsigned y = 0;
    while (ghostty_render_state_row_iterator_next(rows)) {
      Napi::HandleScope scope(env);
      bool links = false;
      if (renderLinks) {
        GhosttyRow raw{};
        bool wrap = false;
        check(ghostty_render_state_row_get(rows, GHOSTTY_RENDER_STATE_ROW_DATA_RAW, &raw));
        check(ghostty_row_get(raw, GHOSTTY_ROW_DATA_WRAP, &wrap));
        check(ghostty_row_get(raw, GHOSTTY_ROW_DATA_HYPERLINK, &links));
        if (wrap) wraps.Set(wraps.Length(), y);
      }
      lines.Set(y, row(env, fg, bg, y, links));
      ++y;
    }
    frame.Set("lines", lines);
    if (wraps.Length()) frame.Set("wraps", wraps);
    return frame;
  }

  static GhosttyKey code(const std::string& name) {
    if (name.size() == 4 && name.compare(0, 3, "Key") == 0 && name[3] >= 'A' && name[3] <= 'Z')
      return GhosttyKey(GHOSTTY_KEY_A + name[3] - 'A');
    if (name.size() == 6 && name.compare(0, 5, "Digit") == 0 && name[5] >= '0' && name[5] <= '9')
      return GhosttyKey(GHOSTTY_KEY_DIGIT_0 + name[5] - '0');
    if (name.size() >= 2 && name.size() <= 3 && name[0] == 'F') {
      const int n = std::atoi(name.c_str() + 1);
      if (n >= 1 && n <= 24) return GhosttyKey(GHOSTTY_KEY_F1 + n - 1);
    }
    static const std::unordered_map<std::string, GhosttyKey> keys = {
      {"Enter", GHOSTTY_KEY_ENTER}, {"NumpadEnter", GHOSTTY_KEY_NUMPAD_ENTER},
      {"Backspace", GHOSTTY_KEY_BACKSPACE}, {"Delete", GHOSTTY_KEY_DELETE},
      {"Tab", GHOSTTY_KEY_TAB}, {"Escape", GHOSTTY_KEY_ESCAPE}, {"Space", GHOSTTY_KEY_SPACE},
      {"Home", GHOSTTY_KEY_HOME}, {"End", GHOSTTY_KEY_END}, {"Insert", GHOSTTY_KEY_INSERT},
      {"PageUp", GHOSTTY_KEY_PAGE_UP}, {"PageDown", GHOSTTY_KEY_PAGE_DOWN},
      {"ArrowUp", GHOSTTY_KEY_ARROW_UP}, {"ArrowDown", GHOSTTY_KEY_ARROW_DOWN},
      {"ArrowLeft", GHOSTTY_KEY_ARROW_LEFT}, {"ArrowRight", GHOSTTY_KEY_ARROW_RIGHT},
      {"Backquote", GHOSTTY_KEY_BACKQUOTE}, {"Backslash", GHOSTTY_KEY_BACKSLASH},
      {"BracketLeft", GHOSTTY_KEY_BRACKET_LEFT}, {"BracketRight", GHOSTTY_KEY_BRACKET_RIGHT},
      {"Comma", GHOSTTY_KEY_COMMA}, {"Equal", GHOSTTY_KEY_EQUAL}, {"Minus", GHOSTTY_KEY_MINUS},
      {"Period", GHOSTTY_KEY_PERIOD}, {"Quote", GHOSTTY_KEY_QUOTE},
      {"Semicolon", GHOSTTY_KEY_SEMICOLON}, {"Slash", GHOSTTY_KEY_SLASH}
    };
    auto it = keys.find(name);
    return it != keys.end() ? it->second : GHOSTTY_KEY_UNIDENTIFIED;
  }

  std::string encode(GhosttyKey k, const std::string& text, int mods) {
    check(ghostty_key_encoder_set_from_terminal(keyboard, vt));
    check(ghostty_key_event_set_action(key, GHOSTTY_KEY_ACTION_PRESS));
    check(ghostty_key_event_set_key(key, k));
    check(ghostty_key_event_set_mods(key, mods));
    check(ghostty_key_event_set_consumed_mods(key, text.empty() ? 0 : mods & GHOSTTY_MODS_SHIFT));
    uint32_t base = k >= GHOSTTY_KEY_A && k <= GHOSTTY_KEY_Z ? 'a' + k - GHOSTTY_KEY_A :
      (text.size() == 1 ? text[0] : 0);
    check(ghostty_key_event_set_unshifted_codepoint(key, base));
    check(ghostty_key_event_set_utf8(key, {reinterpret_cast<const uint8_t*>(text.data()), text.size()}));
    uint8_t buf[256];
    size_t len = 0;
    auto result = ghostty_key_encoder_encode(keyboard, key, buf, sizeof(buf), &len);
    ghostty_key_event_set_utf8(key, {});
    check(result);
    return std::string(reinterpret_cast<char*>(buf), len);
  }

  Napi::Value input(const Napi::CallbackInfo& args) {
    auto name = args[0].As<Napi::String>().Utf8Value();
    auto text = args[1].As<Napi::String>().Utf8Value();
    int mods = args[2].As<Napi::Number>().Int32Value();
    scroll(0, true);
    if (name == "Paste") {
      if (mode(GHOSTTY_MODE_BRACKETED_PASTE)) text = "\x1b[200~" + text + "\x1b[201~";
    } else if (name != "Text") text = encode(code(name), text, mods);
    return Napi::String::New(args.Env(), text);
  }

  std::string mouseReport(GhosttyMouseAction action, GhosttyMouseButton button, float x, float y, int mods) {
    check(ghostty_mouse_encoder_set_from_terminal(mouse, vt));
    const bool pressed = button != GHOSTTY_MOUSE_BUTTON_UNKNOWN && action != GHOSTTY_MOUSE_ACTION_RELEASE;
    check(ghostty_mouse_encoder_set(mouse, GHOSTTY_MOUSE_ENCODER_OPT_ANY_BUTTON_PRESSED, &pressed));
    check(ghostty_mouse_event_set_action(mouseEvent, action));
    if (button == GHOSTTY_MOUSE_BUTTON_UNKNOWN) check(ghostty_mouse_event_clear_button(mouseEvent));
    else check(ghostty_mouse_event_set_button(mouseEvent, button));
    check(ghostty_mouse_event_set_mods(mouseEvent, mods));
    // Pointer capture also delivers drag releases outside the pane.
    check(ghostty_mouse_event_set_position(mouseEvent, {
      std::clamp(x, 0.f, float(geometry.columns * geometry.cell_width - 1)),
      std::clamp(y, 0.f, float(geometry.rows * geometry.cell_height - 1))
    }));
    uint8_t buf[128];
    size_t len = 0;
    check(ghostty_mouse_encoder_encode(mouse, mouseEvent, buf, sizeof(buf), &len));
    return std::string(reinterpret_cast<char*>(buf), len);
  }

  Napi::Value pointer(const Napi::CallbackInfo& args) {
    const auto name = args[0].As<Napi::String>().Utf8Value();
    int button = args[1].As<Napi::Number>().Int32Value();
    int mods = args[4].As<Napi::Number>().Int32Value();
    GhosttyTerminalScrollbar bar{};
    check(ghostty_terminal_get(vt, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &bar));
    // The CLI may have exited or disabled mouse tracking since the last frame.
    if (!tracksMouse(bar) || (mods & GHOSTTY_MODS_SHIFT)) return Napi::String::New(args.Env(), "");
    const auto action = name == "press" ? GHOSTTY_MOUSE_ACTION_PRESS :
      name == "release" ? GHOSTTY_MOUSE_ACTION_RELEASE : GHOSTTY_MOUSE_ACTION_MOTION;
    const auto which = button == 0 ? GHOSTTY_MOUSE_BUTTON_LEFT : button == 1 ? GHOSTTY_MOUSE_BUTTON_MIDDLE :
      button == 2 ? GHOSTTY_MOUSE_BUTTON_RIGHT : GHOSTTY_MOUSE_BUTTON_UNKNOWN;
    return Napi::String::New(args.Env(), mouseReport(action, which,
      args[2].As<Napi::Number>().FloatValue(), args[3].As<Napi::Number>().FloatValue(), mods));
  }

  Napi::Value scrollWheel(const Napi::CallbackInfo& args) {
    int delta = args[0].As<Napi::Number>().Int32Value();
    int mods = args[3].As<Napi::Number>().Int32Value();
    GhosttyTerminalScreen active{};
    GhosttyTerminalScrollbar bar{};
    check(ghostty_terminal_get(vt, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &active));
    check(ghostty_terminal_get(vt, GHOSTTY_TERMINAL_DATA_SCROLLBAR, &bar));
    std::string report;
    if (tracksMouse(bar) && !(mods & GHOSTTY_MODS_SHIFT)) {
      report = mouseReport(GHOSTTY_MOUSE_ACTION_PRESS, delta < 0 ? GHOSTTY_MOUSE_BUTTON_FOUR : GHOSTTY_MOUSE_BUTTON_FIVE,
        args[1].As<Napi::Number>().FloatValue(), args[2].As<Napi::Number>().FloatValue(), mods);
    } else if (active == GHOSTTY_TERMINAL_SCREEN_PRIMARY) {
      scroll(delta);
    } else if (!(mods & GHOSTTY_MODS_SHIFT) && mode(GHOSTTY_MODE_MOUSE_ALTERNATE_SCROLL)) {
      report = encode(delta < 0 ? GHOSTTY_KEY_ARROW_UP : GHOSTTY_KEY_ARROW_DOWN, "", 0);
    }
    std::string data;
    for (int i = 0; i < std::min(5, std::abs(delta)); ++i) data += report;
    return Napi::String::New(args.Env(), data);
  }

public:
  Screen(const Napi::CallbackInfo& args) : Napi::ObjectWrap<Screen>(args) {
    try {
      check(ghostty_terminal_new(nullptr, &vt, 80, 24));
      check(ghostty_render_state_new(nullptr, &state));
      check(ghostty_render_state_row_iterator_new(nullptr, &rows));
      check(ghostty_render_state_row_cells_new(nullptr, &cells));
      check(ghostty_key_encoder_new(nullptr, &keyboard));
      check(ghostty_key_event_new(nullptr, &key));
      check(ghostty_mouse_encoder_new(nullptr, &mouse));
      check(ghostty_mouse_event_new(nullptr, &mouseEvent));
      const bool trackCell = true;
      check(ghostty_mouse_encoder_set(mouse, GHOSTTY_MOUSE_ENCODER_OPT_TRACK_LAST_CELL, &trackCell));
      configure(args.Length() > 0 && args[0].ToBoolean().Value());
    } catch (...) {
      release();
      throw;
    }
  }
  ~Screen() { release(); }
  void dispose(const Napi::CallbackInfo&) { release(); }

  static Napi::Object init(Napi::Env env, Napi::Object exports) {
    exports.Set("Screen", DefineClass(env, "Screen", {
      InstanceMethod("write", &Screen::write), InstanceMethod("resize", &Screen::resize),
      InstanceMethod("snapshot", &Screen::snapshot), InstanceMethod("title", &Screen::title),
      InstanceMethod("frame", &Screen::frame), InstanceMethod("input", &Screen::input),
      InstanceMethod("pointer", &Screen::pointer), InstanceMethod("wheel", &Screen::scrollWheel),
      InstanceMethod("dispose", &Screen::dispose)
    }));
    return exports;
  }
};

static Napi::Object init(Napi::Env env, Napi::Object exports) { return Screen::init(env, exports); }
NODE_API_MODULE(vt, init)
