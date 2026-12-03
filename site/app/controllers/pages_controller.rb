class PagesController < BrowserController
  def stylesheet
    send_file Rails.root.join('app/assets/stylesheets/site.css'), type: 'text/css', disposition: 'inline'
  end
  def guide_stylesheet
    send_file Rails.root.join('static/guide.css'), type: 'text/css', disposition: 'inline'
  end
  def logo_asset
    path = Rails.root.join('static/assets/logos', File.basename(params[:file].to_s))
    return head :not_found unless path.file?
    send_file path, type: 'image/svg+xml', disposition: 'inline'
  end
  def index
    @intro_video = FeatureVideo.find_by(slug: 'introduction')
    @features = Feature.all
    @videos = FeatureVideo.all.index_by(&:slug)
    @latest_acceptance = AcceptanceRun.order(received_at: :desc, id: :desc).first
    @cli_version = @latest_acceptance&.cli_version.presence
  end
  def feature
    @feature = Feature.find(params[:slug])
    @video = FeatureVideo.find_by(slug: params[:slug])
    @feature_docs_html = MarkdownGuide.render_file(@feature['docs']) if @feature['docs'].present?
  end
end
