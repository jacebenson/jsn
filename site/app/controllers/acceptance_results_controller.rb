class AcceptanceResultsController < BrowserController
  def index
    scope = AcceptanceRun.order(received_at: :desc, id: :desc)
    scope = scope.where(mode: params[:mode]) if %w[readonly pdi].include?(params[:mode])
    # Metadata filters precede the history window; legacy unknowns remain visible.
    candidates = scope.to_a
    @targets = candidates.map(&:target_label).uniq.sort
    @tasksets = candidates.map(&:taskset_version).uniq.sort
    candidates.select! { |run| run.target_label == params[:target] } if params[:target].present?
    candidates.select! { |run| run.taskset_version == params[:taskset] } if params[:taskset].present?
    @families = candidates.map { |run| run.public_metadata.dig('release', 'family') || 'unknown' }.uniq.sort
    @builds = candidates.map { |run| run.public_metadata.dig('release', 'build') || 'unknown' }.uniq.sort
    candidates.select! { |run| (run.public_metadata.dig('release', 'family') || 'unknown') == params[:family] } if params[:family].present?
    candidates.select! { |run| (run.public_metadata.dig('release', 'build') || 'unknown') == params[:build] } if params[:build].present?
    @runs = candidates.first(20)
    @version_runs = candidates.group_by { |r| [r.cli_version, r.mode] }.map { |_, group| { latest: group.first, count: group.size } }.first(20)
    @latest = @runs.first
    @latest_failures = @latest ? @latest.acceptance_checks.where.not(status: %w[passed excluded not-run]).order(:check_id).limit(5) : []
    recent_version_run_ids = @version_runs.first(15).map { |e| e[:latest].id }
    checks_by_id = AcceptanceCheck.where(acceptance_run_id: recent_version_run_ids).group_by(&:check_id)
    latest_checks = @latest ? @latest.acceptance_checks.index_by(&:check_id) : {}
    prev_run = @version_runs[1]&.dig(:latest)
    prev_checks = prev_run ? prev_run.acceptance_checks.index_by(&:check_id) : {}
    @task_summary = checks_by_id.map do |check_id, rows|
      passed_rows = rows.select { |c| c.status == 'passed' }
      durations = passed_rows.map { |c| c.duration_ms.to_i }.select(&:positive?)
      avg_ms = durations.any? ? (durations.sum.to_f / durations.size).round : nil
      latest_row = latest_checks[check_id] || rows.first
      prev_row = prev_checks[check_id]
      latest_passed = latest_row&.status == 'passed'
      latest_ms = latest_passed ? latest_row.duration_ms.to_i : nil
      delta_ms = (latest_passed && prev_row&.status == 'passed') ? (latest_ms - prev_row.duration_ms.to_i) : nil
      {
        check_id: check_id,
        latest_status: latest_row&.status || 'unknown',
        latest_ms: latest_ms,
        delta_ms: delta_ms,
        avg_ms: avg_ms,
        passed: passed_rows.size,
        total: rows.size
      }
    end.sort_by { |t| [t[:latest_status] == 'passed' ? 1 : 0, -(t[:avg_ms] || 0)] }
    key = @latest&.comparison_key
    @timings = key ? candidates.select { |run| run.comparison_key == key }.first(20).reverse : []
  end

  def show
    @run = AcceptanceRun.find_by(run_key: params[:run_key])
    return render plain: 'Acceptance run not found.', status: :not_found unless @run
    @local_metadata = @run.public_metadata.presence
    @checks = @run.acceptance_checks.order(:check_id)
    @performance = @run.performance.present? ? JSON.parse(@run.performance) : nil
  rescue JSON::ParserError
    @performance = nil
  end

  def task
    @check_id = params[:check_id].to_s
    rows = AcceptanceCheck.joins(:acceptance_run)
      .includes(:acceptance_run)
      .where(check_id: @check_id)
      .order('acceptance_runs.received_at DESC, acceptance_runs.id DESC')
      .to_a
    return render plain: 'Task not found.', status: :not_found if rows.empty?
    @version_history = rows.group_by { |c| [c.acceptance_run.cli_version, c.acceptance_run.mode] }
      .map { |_, group| { latest: group.first, count: group.size } }
      .first(25)
    @recent_rows = rows.first(30)
  end
end
