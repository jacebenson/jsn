require 'digest'

# Machine intake for snbench result snapshots. An upload lands unpublished: only
# an admin approval makes it visible on /snbench.
class SnbenchIngestController < ApplicationController
  MAX_BYTES = 2_097_152

  def create
    token = ENV['SNBENCH_INGEST_TOKEN'].presence || ENV['ACCEPTANCE_INGEST_TOKEN'].to_s
    return render(json: { error: 'unavailable' }, status: :service_unavailable) if token.empty?

    supplied = request.authorization.to_s.delete_prefix('Bearer ')
    return render(json: { error: 'unauthorized' }, status: :unauthorized) unless
      supplied.bytesize == token.bytesize && ActiveSupport::SecurityUtils.secure_compare(supplied, token)

    raw = request.raw_post
    return invalid if request.content_length.to_i > MAX_BYTES || raw.bytesize > MAX_BYTES

    payload = JSON.parse(raw)
    return invalid unless payload.is_a?(Hash) && payload['run_id'].is_a?(String)

    digest = SnbenchRun.payload_digest(payload)
    existing = SnbenchRun.find_by(run_id: payload['run_id'])
    return existing.payload_digest == digest ? duplicate(existing.run_id) : conflict if existing

    run = SnbenchRun.ingest(payload)
    render json: { status: 'accepted', runId: run.run_id, published: run.published }, status: :created
  rescue JSON::ParserError
    invalid
  rescue ArgumentError => error
    error.message.include?('conflicts') ? conflict : invalid
  rescue ActiveRecord::RecordNotUnique
    existing = SnbenchRun.find_by(run_id: payload&.dig('run_id'))
    existing&.payload_digest == digest ? duplicate(existing.run_id) : conflict
  end

  private

  def invalid = render(json: { error: 'invalid payload' }, status: :unprocessable_entity)
  def duplicate(run_id) = render(json: { status: 'duplicate', runId: run_id })
  def conflict = render(json: { error: 'run id conflict' }, status: :conflict)
end
