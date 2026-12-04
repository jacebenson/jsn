ENV['RAILS_ENV'] = 'test'
require_relative '../config/environment'
require 'minitest/autorun'
require 'rack/test'

class SnbenchTest < Minitest::Test
  include Rack::Test::Methods
  def app = Rails.application

  def setup
    SnbenchAttempt.delete_all
    SnbenchRun.delete_all
    header 'Host', 'www.example.com'
  end

  # Publication is a separate admin decision; these pages assert what a visitor
  # sees, so every fixture used here is approved first.
  def ingest(payload)
    SnbenchRun.ingest(payload).tap { |run| run.update!(published: true) }
  end

  def fixtures
    Dir[Rails.root.join('test/fixtures/snbench/*.json')].sort.map { |file| JSON.parse(File.read(file)) }
  end

  def test_ingest_is_idempotent_and_conflicts_do_not_replace_snapshots
    payload = fixtures.first
    2.times { ingest(payload) }
    assert_equal 1, SnbenchRun.count
    assert_equal payload['attempts'].size, SnbenchAttempt.count
    assert_raises(ArgumentError) { ingest(payload.merge('tool_version' => 'changed')) }
    assert_nil SnbenchRun.first.tool_version
  end

  def test_attempts_are_averaged_within_task_before_tasks
    payload = fixtures.first.deep_dup
    a = payload['attempts'].first
    payload['attempts'] = [a.merge('task' => 'a', 'attempt' => 1, 'pass' => true),
      a.merge('task' => 'a', 'attempt' => 2, 'pass' => false),
      a.merge('task' => 'a', 'attempt' => 3, 'pass' => false),
      a.merge('task' => 'b', 'attempt' => 1, 'pass' => true)]
    run = ingest(payload)
    summary = SnbenchSummary.new(run.snbench_attempts.to_a)
    assert_in_delta 2.0 / 3, summary.mean(:pass)
    assert_in_delta 4.0 / 3, summary.passed
    assert_equal 2, summary.attempted
    get "/snbench/#{run.run_id}"
    assert_equal 200, last_response.status
    assert_includes last_response.body, '66.7%'
  end

  def test_real_fixture_pages_and_filters
    fixtures.each { |payload| ingest(payload) }
    get '/snbench'
    assert_equal 200, last_response.status
    assert_includes last_response.body, '88.2%'
    assert_includes last_response.body, '100.0%'
    assert_includes last_response.body, '0%'
    assert_includes last_response.body, '5 runs, 71 attempts, 34 distinct tasks'
    get '/snbench', track: 'agent', model: 'hermes-local/Qwen3.8-27B-UD-Q4_K_M', tool: 'jsn'
    assert_equal 200, last_response.status
    assert_includes last_response.body, '88.2%'
    refute_includes last_response.body, '/snbench/fixture-nop'
    refute_includes last_response.body, '/snbench/2026-11-23-cpsd'
    get '/snbench/2026-11-23-aamb'
    assert_equal 200, last_response.status
    assert_includes last_response.body, '0%'
    run = SnbenchRun.find_by!(run_id: '2026-11-23-aamb')
    failing = run.snbench_attempts.first.checks.find { |c| !c['ok'] }
    assert_includes last_response.body, ERB::Util.html_escape(failing['what'])
    get '/snbench/missing'
    assert_equal 404, last_response.status
    get '/snbench', tool: 'unknown'
    assert_includes last_response.body, 'No benchmark runs match'
  end

  def test_matrix_always_shows_inventory_and_task_metrics
    ingest(fixtures.find { |p| p['run_id'] == '2026-11-23-aamb' })
    get '/snbench', track: 'agent'
    assert_equal 200, last_response.status
    doc = Nokogiri::HTML(last_response.body)
    rows = doc.css('.snbench-matrix tbody tr')
    assert_equal 34, rows.size
    assert_equal SnbenchCatalog.tasks.map { |t| t['id'] }, rows.map { |r| r['data-task-id'] }
    query = rows.find { |r| r['data-task-id'] == 'query-filtered' }
    assert_includes query.text, '0/1 (0%)'
    assert_includes query.text, '0.1¢'
    assert_includes query.text, '45s'
    assert_equal '—', rows.find { |r| r['data-task-id'] == 'app-install' }.css('td').first.text.strip
    assert_includes doc.at_css('tfoot').text, '0.0/1'
    get '/snbench/2026-11-23-aamb'
    assert_includes last_response.body, '— not run'
    assert_includes last_response.body, 'Shell:'
    assert_includes last_response.body, 'Turns:'
  end

  def test_chart_ranking_and_per_task_resource_totals
    payload = fixtures.find { |p| p['run_id'] == '2026-11-23-aamb' }.deep_dup
    original = payload['attempts'].first
    payload['attempts'] = [original, original.merge('attempt' => 2)]
    run = ingest(payload)
    entry = SnbenchEntry.new(['agent', 'jsn'], [run])
    assert_in_delta original['cost_usd'] * 2, entry.per_task_total(:cost_usd)
    assert_in_delta original['tokens']['output'] * 2, entry.per_task_total(:output)
    %w[cost_usd output turns seconds invalid].each do |metric|
      get '/snbench', metric: metric
      assert_equal 200, last_response.status
      doc = Nokogiri::HTML(last_response.body)
      assert_equal 1, doc.css('[data-chart-panel]:not([hidden]) [data-marker]').size
      assert_equal ['Model & tool', 'Pass rate', 'Avg time', 'Total time', 'Avg output', 'Avg cost', 'Avg turns'], doc.css('.snbench-ranked th').map { |th| th.text.sub(/\s*↕\z/, '').strip }
      assert_includes doc.at_css('.snbench-ranked').text, '1 tasks'
    end
  end

  def test_invalid_attempt_rolls_back_run
    payload = fixtures.first.deep_dup
    payload['attempts'].first['pass'] = 'false'
    assert_raises(ArgumentError) { ingest(payload) }
    assert_equal 0, SnbenchRun.count
    assert_equal 0, SnbenchAttempt.count
  end

  def test_chart_offers_every_dimension_and_scales_cost_logarithmically
    # Two priced configurations so the cost axis has a real range to spread.
    ingest(fixtures.find { |p| p['run_id'] == '2026-11-23-aamb' })
    ingest(fixtures.find { |p| p['run_id'] == '2026-11-23-cpsd' })
    get '/snbench'
    doc = Nokogiri::HTML(last_response.body)
    assert_equal ['Cost (USD)', 'Output tokens', 'Agent steps', 'Seconds'], doc.css('[data-chart-tab]').map(&:text)
    assert_equal 4, doc.css('[data-chart-panel]').size, 'one panel per dimension'
    assert_equal ['cost_usd'], doc.css('[data-chart-panel]:not([hidden])').map { |panel| panel['data-chart-panel'] }
    assert_equal 'true', doc.at_css('[data-chart-tab="cost_usd"]')['aria-selected']
    assert_includes last_response.body, 'cost/task'
    assert_includes last_response.body, '→ cheaper'
    get '/snbench', metric: 'turns'
    doc = Nokogiri::HTML(last_response.body)
    assert_equal ['turns'], doc.css('[data-chart-panel]:not([hidden])').map { |panel| panel['data-chart-panel'] }
    assert_equal 'true', doc.at_css('[data-chart-tab="turns"]')['aria-selected']
    assert_equal 'false', doc.at_css('[data-chart-tab="cost_usd"]')['aria-selected']
  end

  def test_a_run_without_cost_still_charts_a_dimension_that_has_data
    payload = fixtures.find { |p| p['run_id'] == '2026-11-23-aamb' }.deep_dup
    payload['attempts'].each { |attempt| attempt.delete('cost_usd') }
    ingest(payload)
    get '/snbench'
    assert_equal 200, last_response.status
    assert_equal 1, Nokogiri::HTML(last_response.body).css('[data-chart-panel]:not([hidden]) [data-marker]').size, 'the visible chart must still plot a point'
    assert_includes last_response.body, 'No configuration reports Cost per task (USD)'
    assert_includes last_response.body, 'showing Output tokens per task instead'
  end

  # Colour belongs to the harness, not the configuration: two models run through
  # the same CLI share a colour, a different CLI does not.
  def test_colour_marks_the_harness_across_charts_and_legend
    base = fixtures.find { |p| p['run_id'] == '2026-11-23-aamb' }.deep_dup
    [
      { 'run_id' => 'colour-a', 'tool' => 'jsn', 'model' => 'model-a' },
      { 'run_id' => 'colour-b', 'tool' => 'jsn', 'model' => 'model-b' },
      { 'run_id' => 'colour-c', 'tool' => 'curl', 'model' => 'model-a' }
    ].each { |change| ingest(base.merge(change)) }
    get '/snbench'
    doc = Nokogiri::HTML(last_response.body)
    assert_empty doc.css('.snbench-legend'), 'the filters replace the duplicate legend'
    chips = doc.css('.snbench-filters [aria-label="Tools"] .snbench-chip').filter_map do |chip|
      tool = chip.at_css('input')['value']
      next if tool.empty?
      assert_nil chip.at_css('.snbench-swatch'), 'CLI filters use border colour, not a separate dot'
      [tool, chip['style'][/#\h{6}/]]
    end.to_h
    assert_equal %w[curl jsn], chips.keys.sort
    refute_equal chips['jsn'], chips['curl'], 'different harnesses must not share a colour'
    %w[cost_usd output turns seconds].each do |metric|
      colors = doc.css("[data-chart-panel=\"#{metric}\"] [data-marker]").map { |m| [m['data-tool'], m['data-color']] }
      assert_equal 3, colors.size, "#{metric} chart must plot every configuration"
      colors.each { |tool, color| assert_equal chips[tool], color, "#{metric} marker colour must match its harness chip" }
      assert_equal 2, colors.map(&:last).uniq.size, "#{metric} chart must show one colour per harness"
    end
    ranked = doc.css('.snbench-ranked tbody tr .snbench-swatch').map { |swatch| swatch['style'][/#\h{6}/] }
    assert_equal chips.values.sort, ranked.uniq.sort, 'the ranked table must use the harness palette'
  end

  def test_markers_use_vendor_logos_and_fall_back_to_a_badge
    base = fixtures.find { |payload| payload['run_id'] == '2026-11-23-aamb' }.deep_dup
    ingest(base.merge('run_id' => 'logo-known', 'model' => 'deepseek-v4.1-flash'))
    ingest(base.merge('run_id' => 'logo-unknown', 'model' => 'mystery-model-9'))
    get '/snbench'
    doc = Nokogiri::HTML(last_response.body)
    logos = doc.css('[data-chart-panel="cost_usd"] image').map { |image| image['href'] }
    assert_includes logos, '/assets/logos/deepseek.svg?v=1', 'a known vendor must use its logo'
    badges = doc.css('[data-chart-panel="cost_usd"] [data-marker] text').map(&:text)
    assert_includes badges, 'MY', 'a model without a logo must keep its badge'
  end

  def test_every_vendor_logo_referenced_by_the_helper_exists
    SnbenchHelper::SNBENCH_VENDOR_LOGOS.each_value do |file|
      assert File.exist?(Rails.root.join("static/assets/logos/#{file}.svg")), "missing static/assets/logos/#{file}.svg"
    end
  end

  # Production showed two harnesses landing on the same coordinate and drawing
  # as a single dot.
  def test_markers_that_share_a_coordinate_are_separated
    base = fixtures.find { |payload| payload['run_id'] == '2026-11-23-aamb' }.deep_dup
    ingest(base.merge('run_id' => 'same-a', 'tool' => 'sn'))
    ingest(base.merge('run_id' => 'same-b', 'tool' => 'ServiceNow'))
    get '/snbench'
    doc = Nokogiri::HTML(last_response.body)
    rings = doc.css('[data-chart-panel="cost_usd"] [data-marker] circle').select { |circle| circle['r'].to_f.between?(11, 13) }
    assert_equal 2, rings.size
    coords = rings.map { |circle| [circle['cx'], circle['cy']] }
    refute_equal coords[0], coords[1], 'markers sharing a coordinate must be separated'
  end

  def test_models_can_be_excluded_one_at_a_time
    base = fixtures.find { |payload| payload['run_id'] == '2026-11-23-aamb' }.deep_dup
    ingest(base.merge('run_id' => 'pick-a', 'model' => 'deepseek/deepseek-flash'))
    ingest(base.merge('run_id' => 'pick-b', 'model' => 'openrouter/openai/gpt-6-luna'))
    get '/snbench'
    doc = Nokogiri::HTML(last_response.body)
    chips = doc.css('[aria-label="Model families"] .snbench-chip')
    assert_equal 2, chips.size, 'each family gets a chip'
    assert_equal %w[DeepSeek OpenAI], chips.map { |chip| chip.at_css('span').text.strip }.sort

    get '/snbench', models: ['openrouter/openai/gpt-6-luna']
    doc = Nokogiri::HTML(last_response.body)
    assert_equal ['gpt-6-luna'], doc.css('.snbench-ranked tbody tr').map { |row| row.at_css('td a').text.strip }
    assert_equal 1, doc.css('[data-chart-panel="cost_usd"] [data-marker]').size

    get '/snbench', model_filter: '1'
    assert_includes last_response.body, 'No benchmark runs match these filters.'
  end
end
