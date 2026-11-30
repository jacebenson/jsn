module SnbenchHelper
  # One stable colour per configuration, in the order the page already numbers
  # them, so a marker and its legend chip always match across every chart.
  SNBENCH_COLORS = %w[
    #174e38 #a34c13 #2f5d8a #7a4b8f #8a6a1f #1f7a6b #8c3b4a #4c5d2a
  ].freeze

  def snbench_color(index)
    SNBENCH_COLORS[index.to_i % SNBENCH_COLORS.size]
  end
end
