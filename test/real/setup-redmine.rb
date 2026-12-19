# Prepares a throwaway Redmine (the official Docker image) for `npm run test:real`.
# Run inside the container:  bin/rails runner /tmp/setup-redmine.rb
# Never run this against a Redmine that holds real data.
Setting.rest_api_enabled = '1'
begin
  Redmine::DefaultData::Loader.load('ja')
rescue => e
  puts "default data already loaded (#{e.message})"
end

project = Project.find_or_create_by!(identifier: 'mcp-test') do |p|
  p.name = 'MCPテスト'
  p.is_public = false
  p.tracker_ids = Tracker.pluck(:id)
  p.enabled_module_names = %w[issue_tracking]
end

admin = User.find_by!(login: 'admin')
manager = Role.where(builtin: 0).order(:position).first
developer = Role.where(builtin: 0).order(:position).second
Member.create!(project: project, user: admin, roles: [manager]) unless Member.exists?(project: project, user: admin)

limited = User.find_by(login: 'limited') || begin
  pw = SecureRandom.hex(16)
  User.create!(login: 'limited', firstname: '一般', lastname: '利用者', mail: 'limited@example.invalid',
               password: pw, password_confirmation: pw)
end
Member.create!(project: project, user: limited, roles: [developer]) unless Member.exists?(project: project, user: limited)

limited_key = (Token.find_by(user: limited, action: 'api') || Token.create!(user: limited, action: 'api')).value
File.write('/tmp/redmine-keys', "#{admin.api_key}\n#{limited_key}\n")
puts "ready: project=#{project.identifier}"
