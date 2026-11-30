ENV['RAILS_ENV'] = 'test'
require_relative '../config/environment'
require 'minitest/autorun'
require 'rack/test'

# Ingest is machine-only and every run lands private; approval is an admin act.
class SnbenchPublicationTest < Minitest::Test
  include Rack::Test::Methods
  def app = Rails.application

  INGEST_TOKEN = 'snbench-fixture-token'

  # The login rate limiter is per client IP and lives in process memory, so a
  # suite that signs in repeatedly must not share one bucket.
  @@client_ip = 0
  def setup
    @@client_ip += 1
    env 'REMOTE_ADDR', "10.77.#{@@client_ip / 250}.#{@@client_ip % 250}"
    SnbenchAttempt.delete_all
    SnbenchRun.delete_all
    LoginSession.delete_all
    User.delete_all
    clear_cookies
    header 'Host', 'www.example.com'
    ENV['SNBENCH_INGEST_TOKEN'] = INGEST_TOKEN
  end

  def teardown
    ENV.delete('SNBENCH_INGEST_TOKEN')
  end

  def payload
    @payload ||= JSON.parse(File.read(Rails.root.join('test/fixtures/snbench/2026-11-23-aamb-jsn-agent-deepseek%2Fdeepseek-flash.json')))
  end

  def post_json(body, token: INGEST_TOKEN)
    header 'Authorization', "Bearer #{token}"
    header 'Content-Type', 'application/json'
    post '/api/snbench/runs', JSON.generate(body)
  ensure
    header 'Authorization', nil
    header 'Content-Type', nil
  end

  def sign_up_admin
    User.create!(email: 'owner@example.test', password: 'a long test password', admin: true)
    post '/login', email: 'owner@example.test', password: 'a long test password'
    assert_equal 302, last_response.status
  end

  def test_ingest_is_unavailable_without_a_configured_token
    ENV.delete('SNBENCH_INGEST_TOKEN')
    ENV.delete('ACCEPTANCE_INGEST_TOKEN')
    post_json(payload)
    assert_equal 503, last_response.status
    assert_equal 0, SnbenchRun.count
  end

  def test_ingest_rejects_a_wrong_token
    post_json(payload, token: 'not-the-token')
    assert_equal 401, last_response.status
    assert_equal 0, SnbenchRun.count
  end

  def test_an_ingested_run_is_private_until_approved
    post_json(payload)
    assert_equal 201, last_response.status
    assert_equal 'accepted', JSON.parse(last_response.body)['status']
    run = SnbenchRun.find_by!(run_id: payload['run_id'])
    refute run.published, 'an ingest must not publish itself'

    get '/snbench'
    assert_equal 200, last_response.status
    refute_includes last_response.body, payload['run_id']
    get "/snbench/#{payload['run_id']}"
    assert_equal 404, last_response.status
  end

  def test_replaying_the_same_snapshot_is_a_duplicate_and_a_changed_one_conflicts
    post_json(payload)
    assert_equal 201, last_response.status
    post_json(payload)
    assert_equal 200, last_response.status
    assert_equal 'duplicate', JSON.parse(last_response.body)['status']
    post_json(payload.merge('tool_version' => 'changed'))
    assert_equal 409, last_response.status
    assert_equal 1, SnbenchRun.count
  end

  def test_invalid_payloads_are_refused_without_writing
    post_json({ 'run_id' => payload['run_id'] })
    assert_equal 422, last_response.status
    post_json(payload.merge('attempts' => []))
    assert_equal 422, last_response.status
    header 'Authorization', "Bearer #{INGEST_TOKEN}"
    header 'Content-Type', 'application/json'
    post '/api/snbench/runs', 'not json'
    header 'Content-Type', nil
    header 'Authorization', nil
    assert_equal 422, last_response.status
    assert_equal 0, SnbenchRun.count
    assert_equal 0, SnbenchAttempt.count
  end

  def test_admin_sees_the_draft_and_approval_publishes_it
    post_json(payload)
    run = SnbenchRun.find_by!(run_id: payload['run_id'])
    sign_up_admin

    # Being signed in is not permission to see drafts on the public page: that is
    # exactly how an admin unapproves a run, reloads, sees it still there, and
    # approves it again by mistake.
    get '/snbench'
    assert_equal 200, last_response.status
    refute_includes last_response.body, payload['run_id'], 'the public page must not show a draft'
    get '/snbench?drafts=1'
    assert_includes last_response.body, payload['run_id']
    assert_includes last_response.body, 'Draft preview'
    get "/snbench/#{payload['run_id']}"
    assert_equal 404, last_response.status, 'a draft detail page is private'
    get "/snbench/#{payload['run_id']}?drafts=1"
    assert_equal 200, last_response.status

    get '/admin'
    assert_equal 200, last_response.status
    assert_includes last_response.body, payload['run_id']
    assert_includes last_response.body, 'pending'

    patch "/admin/snbench/#{run.run_id}"
    assert_equal 302, last_response.status
    assert run.reload.published

    post '/logout', _method: 'delete'
    clear_cookies
    get "/snbench/#{payload['run_id']}"
    assert_equal 200, last_response.status
    get '/snbench'
    assert_includes last_response.body, payload['run_id']
  end

  def test_a_non_admin_cannot_approve
    post_json(payload)
    run = SnbenchRun.find_by!(run_id: payload['run_id'])
    User.create!(email: 'reader@example.test', password: 'a long test password', admin: false)
    post '/login', email: 'reader@example.test', password: 'a long test password'
    assert_equal 302, last_response.status
    patch "/admin/snbench/#{run.run_id}"
    assert_equal 403, last_response.status
    refute run.reload.published
  end

  def test_approval_toggles_over_json_so_the_queue_updates_in_place
    post_json(payload)
    run = SnbenchRun.find_by!(run_id: payload['run_id'])
    sign_up_admin
    get '/admin'
    assert_includes last_response.body, 'class="snbench-toggle"', 'the form must be wired for in-place updates'
    assert_includes last_response.body, 'data-snbench-status'

    patch "/admin/snbench/#{run.run_id}", {}, { 'HTTP_ACCEPT' => 'application/json' }
    assert_equal 200, last_response.status
    assert_equal 'application/json', last_response.media_type
    body = JSON.parse(last_response.body)
    assert_equal true, body['published']
    assert_equal 'public', body['status']
    assert_equal 'Unpublish', body['action']
    assert run.reload.published

    patch "/admin/snbench/#{run.run_id}", {}, { 'HTTP_ACCEPT' => 'application/json' }
    body = JSON.parse(last_response.body)
    assert_equal false, body['published']
    assert_equal 'pending', body['status']
    assert_equal 'Approve', body['action']
    refute run.reload.published
  end

  # The browser posts the form with _method=patch; this proves that exact wire
  # format answers JSON, which is what makes the queue update without a reload.
  def test_the_browser_form_post_reaches_the_json_toggle
    post_json(payload)
    run = SnbenchRun.find_by!(run_id: payload['run_id'])
    sign_up_admin
    post "/admin/snbench/#{run.run_id}", { _method: 'patch' }, { 'HTTP_ACCEPT' => 'application/json' }
    assert_equal 200, last_response.status
    assert_equal 'application/json', last_response.media_type
    assert_equal true, JSON.parse(last_response.body)['published']
    assert run.reload.published
  end
end
