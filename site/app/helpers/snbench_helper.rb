module SnbenchHelper
  # Colours are allocated per CLI, so every model measured through the same
  # tool reads as one family across every chart.
  SNBENCH_COLORS = %w[
    #174e38 #a34c13 #2f5d8a #7a4b8f #8a6a1f #1f7a6b #8c3b4a #4c5d2a
  ].freeze

  def snbench_coverage(entry, metric)
    coverage = entry.summary.coverage(metric.to_sym)
    "#{coverage[:measured]}/#{coverage[:total]} tasks measured"
  end

  def snbench_color(index)
    SNBENCH_COLORS[index.to_i % SNBENCH_COLORS.size]
  end

  def snbench_tool_colors(tools)
    tools.compact.uniq.sort.each_with_index.to_h { |tool, index| [tool, snbench_color(index)] }
  end

  def snbench_tool_color(tool, colors)
    colors[tool] || SNBENCH_COLORS.first
  end

  # Short harness name for labels: "sn (service-now)" reads as "sn".
  def snbench_tool_short(tool)
    tool.to_s.split(/[ (]/, 2).first.to_s
  end

  def snbench_cli_label(tool)
    text = tool.to_s.downcase
    return 'now-sdk' if text.include?('now-sdk')
    return 'curl' if text.include?('curl')
    return 'jsn' if text.start_with?('jsn')
    return 'sn' if text.include?('rust') || text.start_with?('sn (')
    tool
  end

  def snbench_tool_logo(tool)
    key = tool.to_s.downcase
    return '/assets/logos/rust.svg?v=1' if key.include?('rust') || key.start_with?('sn')
    return '/assets/logos/curl.svg?v=1' if key.include?('curl')
    return '/assets/logos/servicenow.svg?v=1' if key.include?('now-sdk') || key.include?('servicenow')
    nil
  end

  def snbench_tool_icon(tool)
    key = tool.to_s.downcase
    return '⚡' if key.start_with?('jsn')
    return '🦀' if key.start_with?('sn') || key.include?('rust')
    return '🌐' if key.include?('curl')
    return '🔌' if key.include?('mcp')
    return '🟢' if key.include?('now-sdk') || key.include?('servicenow')
    '🛠'
  end

  # Vendor marks live in site/static/assets/logos and are served from
  # /assets/logos at runtime. Models without a mark fall back to a two-letter
  # badge rather than inventing one.
  SNBENCH_VENDOR_LOGOS = {
    'openai' => 'openai', 'claude' => 'claude', 'gemini' => 'googlegemini',
    'deepseek' => 'deepseek', 'grok' => 'x', 'meta' => 'meta', 'kimi' => 'kimi',
    'qwen' => 'qwen', 'mistral' => 'mistralai', 'ollama' => 'ollama',
    'perplexity' => 'perplexity'
  }.freeze

  SNBENCH_VENDOR_PATTERNS = [
    [/(gpt|openai|chatgpt)/, 'openai'],
    [/(claude|anthropic|sonnet|opus|haiku)/, 'claude'],
    [/(gemini|gemma|google|palm)/, 'gemini'],
    [/(deepseek)/, 'deepseek'],
    [/(grok|xai)/, 'grok'],
    [/(llama|meta)/, 'meta'],
    [/(kimi|moonshot)/, 'kimi'],
    [/(qwen)/, 'qwen'],
    [/(mistral|mixtral|codestral)/, 'mistral'],
    [/(ollama)/, 'ollama'],
    [/(perplexity|sonar)/, 'perplexity']
  ].freeze

  def snbench_model_family(model)
    slug = SNBENCH_VENDOR_PATTERNS.find { |pattern, _| model.to_s.downcase.match?(pattern) }&.last
    return 'anthropic' if slug == 'claude'
    slug || model.to_s.split('/').first.to_s
  end

  def snbench_family_label(family)
    { 'qwen' => 'Qwen', 'deepseek' => 'DeepSeek', 'openai' => 'OpenAI',
      'anthropic' => 'Anthropic', 'gemini' => 'Google', 'meta' => 'Meta' }.fetch(family, family.to_s.capitalize)
  end

  def snbench_vendor_logo(model)
    key = model.to_s.downcase
    slug = SNBENCH_VENDOR_PATTERNS.find { |pattern, _| key.match?(pattern) }&.last
    slug && "/assets/logos/#{SNBENCH_VENDOR_LOGOS[slug]}.svg?v=1"
  end

  # Chart labels carry the model only: the harness is already the colour.
  # "openrouter/openai/gpt-6-luna" reads as "gpt-6-luna", trimmed to fit.
  def snbench_model_label(model)
    name = model.to_s.split('/').reject(&:empty?).last.to_s
    name = name.split(':').first.to_s if name.include?(':')
    name = model.to_s if name.empty?
    name.length > 20 ? "#{name[0, 19]}…" : name
  end

  # Two letters of the model family stand in for its logo when none exists.
  def snbench_model_badge(model)
    family = model.to_s.split(%r{[-_/ .]}).reject(&:empty?).first.to_s
    family = model.to_s[0, 2] if family.empty?
    family[0, 2].to_s.upcase
  end
end
