class AddPublishedToSnbenchRuns < ActiveRecord::Migration[8.1]
  # Runs are private until an admin approves them. Rows that predate this gate
  # were already public, so they keep what visitors could see before.
  def up
    add_column :snbench_runs, :published, :boolean, null: false, default: false
    add_index :snbench_runs, :published
    execute 'UPDATE snbench_runs SET published = TRUE'
  end

  def down
    remove_column :snbench_runs, :published
  end
end
