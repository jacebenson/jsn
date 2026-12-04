# Each distinct task has equal weight, regardless of its attempt count.
class SnbenchSummary
  attr_reader :tasks

  def initialize(attempts)
    @tasks = attempts.group_by(&:task)
  end

  # No agent usage exists when fixture preparation failed. Keep those attempts
  # in scores/history and total elapsed time, but out of agent-resource averages.
  AGENT_METRICS = %i[input output turns cost_usd agent_seconds].freeze

  def metric_tasks(key)
    return tasks unless AGENT_METRICS.include?(key)
    tasks.transform_values { |attempts| attempts.reject { |attempt| attempt.measurements['setup_failed'] == true } }
      .reject { |_, attempts| attempts.empty? }
  end

  def coverage(key)
    measured = metric_tasks(key).count { |_, attempts| attempts.all? { |attempt| !attempt.metric(key).nil? } }
    { measured: measured, total: attempted }
  end

  def mean(key)
    values = metric_tasks(key).values.map do |attempts|
      samples = attempts.map { |attempt| attempt.metric(key) }
      next nil if samples.any?(&:nil?)
      samples.sum.to_f / samples.size
    end
    return nil if values.empty? || values.any?(&:nil?)
    values.sum / values.size
  end

  def passed = tasks.values.sum { |attempts| attempts.count(&:passed).to_f / attempts.size }
  def attempted = tasks.size
end
