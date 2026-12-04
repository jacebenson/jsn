ENV['RAILS_ENV'] = 'test'
require_relative '../config/environment'
require 'minitest/autorun'
require 'rack/test'

class SnbenchResourceCoverageTest < Minitest::Test
  include Rack::Test::Methods
  def app = Rails.application

  def setup
    SnbenchAttempt.delete_all
    SnbenchRun.delete_all
    header 'Host', 'www.example.com'
  end

  def payload
    original = JSON.parse(File.read(Rails.root.join('test/fixtures/snbench/2026-11-23-aamb-jsn-agent-deepseek%2Fdeepseek-flash.json')))
    original.merge('run_id' => 'resource-coverage', 'model' => 'local/coverage-model', 'attempts' => [
      { 'task' => 'query-filtered', 'category' => 'query', 'attempt' => 1, 'pass' => true, 'checks' => [], 'tokens' => { 'input' => 500, 'output' => 1000 }, 'turns' => 2, 'cost_usd' => 0.02, 'agent_seconds' => 10, 'seconds' => 12 },
      { 'task' => 'get-by-number', 'category' => 'query', 'attempt' => 1, 'pass' => true, 'checks' => [], 'tokens' => { 'input' => 1500, 'output' => 3000 }, 'turns' => 4, 'cost_usd' => 0.06, 'agent_seconds' => 30, 'seconds' => 32 },
      { 'task' => 'flow-trigger-why', 'category' => 'debug', 'attempt' => 1, 'pass' => false, 'checks' => [], 'setup_failed' => true, 'discounted' => true, 'seconds' => 90 }
    ])
  end

  def entry_for(data)
    run = SnbenchRun.ingest(data)
    run.update!(published: true)
    SnbenchEntry.new(['agent', 'jsn', data['model']], [run])
  end

  def test_setup_failure_does_not_erase_measured_resources_or_change_score
    data = payload
    entry = entry_for(data)
    assert_in_delta 2000, entry.per_task_total(:output)
    assert_in_delta 2000, entry.summary.mean(:output)
    assert_in_delta 0.04, entry.per_task_total(:cost_usd)
    assert_in_delta 3, entry.per_task_total(:turns)
    assert_in_delta 20, entry.per_task_total(:agent_seconds)
    assert_in_delta 200.0 / 3, entry.score
    # Legacy seconds are total attempt time, including preparation, not agent time.
    assert_in_delta 134.0 / 3, entry.per_task_total(:seconds)
    assert_equal({ measured: 2, total: 3 }, entry.summary.coverage(:output))
    assert_equal data, payload, 'the calculation must not mutate the source snapshot'
    get '/snbench'
    assert_equal 200, last_response.status
    doc = Nokogiri::HTML(last_response.body)
    %w[output turns cost_usd].each do |metric|
      assert_equal 1, doc.css("[data-chart-panel=\"#{metric}\"] [data-marker]").size
      assert_includes doc.at_css("[data-chart-panel=\"#{metric}\"]").text, '2/3 tasks measured'
    end
    assert_includes doc.at_css('.snbench-ranked').text, '2/3 tasks measured'
    assert_equal SnbenchRun.payload_digest(data), entry.runs.first.payload_digest
  end

  def test_missing_usage_after_agent_execution_stays_unknown
    data = payload
    data['attempts'][1].delete('tokens')
    entry = entry_for(data)
    assert_nil entry.per_task_total(:output)
    assert_nil entry.summary.mean(:output)
    assert_equal({ measured: 1, total: 3 }, entry.summary.coverage(:output))
    assert_in_delta 3, entry.per_task_total(:turns)
  end

  def test_setup_only_configuration_has_no_fabricated_zero_metrics
    data = payload
    data['attempts'] = [data['attempts'].last]
    entry = entry_for(data)
    assert_nil entry.per_task_total(:output)
    assert_nil entry.summary.mean(:output)
    assert_equal({ measured: 0, total: 1 }, entry.summary.coverage(:output))
    assert_equal 0, entry.score
  end

  def test_two_filter_rows_group_model_families_and_keep_cli_selection_independent
    [
      ['qwen-jsn', 'beast2/Qwen3.8-35B', 'jsn'],
      ['qwen-curl', 'beast2/Qwen3-Coder-Next', 'curl'],
      ['deepseek-jsn', 'deepseek/deepseek-flash', 'jsn'],
      ['claude-sdk', 'openrouter/anthropic/claude-haiku', 'ServiceNow SDK CLI (now-sdk)']
    ].each do |id, model, tool|
      entry_for(payload.merge('run_id' => id, 'model' => model, 'tool' => tool))
    end
    get '/snbench'
    doc = Nokogiri::HTML(last_response.body)
    assert_equal ['Model families', 'Tools'], doc.css('.snbench-filters [role="group"]').map { |row| row['aria-label'] }
    assert_equal %w[anthropic deepseek qwen], doc.css('input[name="families[]"]').map { |input| input['value'] }
    assert_equal 3, doc.css('input[name="families[]"][checked]').size
    assert_includes doc.at_css('[aria-label="Tools"]').text, 'now-sdk'
    assert_empty doc.css('.snbench-legend')
    get '/snbench', families: ['qwen'], family_filter: '1'
    doc = Nokogiri::HTML(last_response.body)
    assert_equal 2, doc.css('.snbench-ranked tbody tr').size
    assert_equal 4, doc.css('input[name="tool"]').size, 'CLI controls stay visible after family selection'
    get '/snbench', families: ['qwen'], family_filter: '1', tool: 'curl'
    doc = Nokogiri::HTML(last_response.body)
    assert_equal 1, doc.css('.snbench-ranked tbody tr').size
    assert_includes doc.at_css('.snbench-ranked').text, 'Qwen3-Coder-Next'
    get '/snbench', family_filter: '1'
    assert_includes last_response.body, 'No benchmark runs match'
    get '/snbench'
    assert_equal 4, Nokogiri::HTML(last_response.body).css('.snbench-ranked tbody tr').size
  end

  def test_setup_retry_is_excluded_but_real_repetitions_still_sum_within_task
    data = payload
    first = data['attempts'].first
    data['attempts'] = [first, first.merge('attempt' => 2),
      data['attempts'].last.merge('task' => first['task'], 'attempt' => 3)]
    entry = entry_for(data)
    assert_in_delta 2000, entry.per_task_total(:output)
    assert_in_delta 1000, entry.summary.mean(:output)
    assert_equal({ measured: 1, total: 1 }, entry.summary.coverage(:output))
  end
end
