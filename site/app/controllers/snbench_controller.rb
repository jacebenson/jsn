class SnbenchController < BrowserController
  def index
    # Approving and unpublishing only makes sense if the page you check afterwards
    # is the page the public sees. Drafts therefore need an explicit request, even
    # for an admin, or the person doing the approving cannot tell what they did.
    @drafts_preview = admin_viewer? && params[:drafts] == '1'
    scope = (@drafts_preview ? SnbenchRun.all : SnbenchRun.published).includes(:snbench_attempts)
    @filters = %w[tool model track].to_h { |key| [key, scope.distinct.order(key).pluck(key).compact] }
    @filters.each_key { |key| scope = scope.where(key => params[key]) if params[key].present? }
    # Models can be excluded one at a time, the way deepswe lets you pick the
    # field. An empty selection means "every model".
    @selected_models = Array(params[:models]).reject(&:blank?).uniq
    if @selected_models.present?
      scope = scope.where(model: @selected_models)
    elsif params[:model_filter].present?
      scope = scope.none
    end
    @families = @filters['model'].group_by { |model| helpers.snbench_model_family(model) }
    @selected_families = if params[:families].present? || params[:family_filter].present?
      Array(params[:families]).reject(&:blank?).uniq
    else
      @families.keys
    end
    if params[:families].present? || params[:family_filter].present?
      scope = scope.where(model: @selected_families.flat_map { |family| @families.fetch(family, []) })
    end
    @runs = scope.order(date: :desc, run_id: :asc).to_a
    # Keep controls and incompatible tasksets/builds separate, even when filters are absent.
    @groups = @runs.group_by { |run| run.attributes.values_at('track', 'tool', 'model', 'agent_runner', 'benchmark', 'tasks_digest', 'instance_build') }
    @attempt_count = @runs.sum { |run| run.snbench_attempts.size }
    @entries = @groups.map { |key, runs| SnbenchEntry.new(key, runs) }.sort_by { |entry| [-entry.score, entry.label] }
    @x_metrics = {
      'cost_usd' => 'Cost per task (USD)',
      'output' => 'Output tokens per task',
      'turns' => 'Agent steps per task',
      'seconds' => 'Seconds per task'
    }
    @x_metric = @x_metrics.key?(params[:metric]) ? params[:metric] : 'cost_usd'
    # A run that reports no cost (a free model, say) leaves the default axis with
    # nothing to plot. Show a dimension that has data instead of an empty chart,
    # and say which one was requested.
    agent_entries = @entries.select { |entry| entry.key[0] == 'agent' }
    @x_fallback = nil
    unless agent_entries.any? { |entry| entry.per_task_total(@x_metric.to_sym) }
      available = @x_metrics.keys.find do |metric|
        metric != @x_metric && agent_entries.any? { |entry| entry.per_task_total(metric.to_sym) }
      end
      if available
        @x_fallback = @x_metric
        @x_metric = available
      end
    end
  end

  def show
    scope = (admin_viewer? && params[:drafts] == '1') ? SnbenchRun.all : SnbenchRun.published
    @run = scope.includes(:snbench_attempts).find_by(run_id: params[:run_key])
    return render plain: 'snbench run not found.', status: :not_found unless @run
    @summary = SnbenchSummary.new(@run.snbench_attempts.to_a)
  end

  private

  def admin_viewer?
    current_user&.admin? || false
  end
end
